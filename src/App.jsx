import { useCallback, useEffect, useRef, useState } from 'react';
import Landing from './components/Landing.jsx';
import Generating from './components/Generating.jsx';
import Chat from './components/Chat.jsx';
import SettingsPanel from './components/SettingsPanel.jsx';
import { compactCastMemory, createStory, continueStory } from './lib/api.js';
import {
  imageModelNeedsReference,
  loadImageModel,
  loadReferenceImage,
  saveImageModel,
  saveReferenceImage
} from './lib/imageModels.js';
import { loadLanguageModel, saveLanguageModel } from './lib/languageModels.js';
import {
  appendMemoryBank,
  applyCastUpdates,
  clearSession,
  identityLocksFor,
  loadSession,
  makeId,
  makeSession,
  normalizeSessionMemory,
  saveSession
} from './lib/session.js';

function errorDetails(error) {
  return {
    name: error?.name,
    message: error?.message,
    code: error?.code,
    status: error?.status
  };
}

function countUserTurns(messages) {
  return messages.filter((message) => message.type === 'user').length;
}

const MEMORY_MAX_MESSAGES = 30;
const MEMORY_KEEP_MESSAGES = 24;

export default function App() {
  const [session, setSession] = useState(() => loadSession());
  const [view, setView] = useState(() => (session ? 'chat' : 'home'));
  const [draft, setDraft] = useState('');
  const [createError, setCreateError] = useState('');
  const [chatError, setChatError] = useState('');
  const [isReplying, setIsReplying] = useState(false);
  const [imageModel, setImageModel] = useState(loadImageModel);
  const [referenceImage, setReferenceImage] = useState(loadReferenceImage);
  const [languageModel, setLanguageModel] = useState(loadLanguageModel);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [logs, setLogs] = useState(() => [
    {
      id: makeId(),
      at: Date.now(),
      level: 'info',
      scope: 'app',
      message: session ? 'Session restored from browser storage' : 'App ready',
      details: session
        ? { sessionId: session.id, title: session.story?.title, messages: session.messages?.length }
        : { view: 'home' }
    }
  ]);
  const createAbortRef = useRef(null);
  const replyAbortRef = useRef(null);

  const addLog = useCallback((entry) => {
    setLogs((current) => {
      const at = Date.now();
      const nextEntry = {
        id: makeId(),
        at,
        level: 'info',
        scope: 'app',
        message: '',
        ...entry
      };
      const last = current[current.length - 1];
      const isDuplicate =
        last &&
        at - last.at < 800 &&
        last.scope === nextEntry.scope &&
        last.level === nextEntry.level &&
        last.turn === nextEntry.turn &&
        last.message === nextEntry.message &&
        JSON.stringify(last.details) === JSON.stringify(nextEntry.details);

      if (isDuplicate) return current;

      const next = [...current, nextEntry];
      return next.length > 180 ? next.slice(-180) : next;
    });
  }, []);

  useEffect(() => {
    if (session) saveSession(session);
  }, [session]);

  useEffect(() => {
    document.title = session?.story?.title
      ? `${session.story.title} — PersonaPlay`
      : 'PersonaPlay — A story that answers back';
  }, [session]);

  useEffect(() => () => {
    createAbortRef.current?.abort();
    replyAbortRef.current?.abort();
  }, []);

  const handleCreate = async () => {
    const prompt = draft.trim();
    if (prompt.length < 12) return;

    setSettingsOpen(false);
    setCreateError('');
    setLogs([]);
    setView('creating');
    const controller = new AbortController();
    createAbortRef.current = controller;
    const started = performance.now();

    addLog({
      scope: 'story',
      level: 'info',
      turn: 0,
      message: 'Creating story from blueprint',
      details: {
        endpoint: '/api/story',
        request: { prompt }
      }
    });

    try {
      const result = await createStory(prompt, {
        signal: controller.signal,
        languageModel,
        imageModel
      });
      if (controller.signal.aborted) return;

      addLog({
        scope: 'story',
        level: 'success',
        turn: 0,
        message: 'Story and cast generated',
        details: {
          durationMs: Math.round(performance.now() - started),
          response: result
        }
      });

      const nextSession = makeSession(result.story, result.characters, prompt);
      const visualPrompt = result.story.visualPrompt || nextSession.sceneImagePrompt;
      nextSession.sceneImagePrompt = visualPrompt;
      nextSession.sceneIdentityLocks = identityLocksFor(nextSession.characters, nextSession.activeCharacterIds);
      nextSession.scenePresentCharacterIds = nextSession.activeCharacterIds;
      nextSession.sceneEnvironment = '';
      nextSession.sceneShift = 'continue';
      nextSession.scenePreviousImagePrompt = '';
      nextSession.story = { ...nextSession.story, visualPrompt };
      setSession(nextSession);
      setDraft('');
      setView('chat');
    } catch (error) {
      if (controller.signal.aborted) return;
      addLog({
        scope: 'story',
        level: 'error',
        turn: 0,
        message: 'Story creation failed',
        details: { durationMs: Math.round(performance.now() - started), error: errorDetails(error) }
      });
      setCreateError(error?.message || 'The story could not begin. Please try again.');
      setView('home');
    } finally {
      if (createAbortRef.current === controller) createAbortRef.current = null;
    }
  };

  const handleCancelCreate = () => {
    addLog({ scope: 'story', level: 'info', message: 'Story creation cancelled' });
    createAbortRef.current?.abort();
    createAbortRef.current = null;
    setView('home');
  };

  const compactSessionMemory = async (snapshot, signal) => {
    if (snapshot.messages.length <= MEMORY_MAX_MESSAGES) return snapshot;

    const archivedCount = snapshot.messages.length - MEMORY_KEEP_MESSAGES;
    const archive = snapshot.messages
      .slice(0, -MEMORY_KEEP_MESSAGES)
      .slice(-32);
    if (archive.length === 0) return snapshot;

    const started = performance.now();
    const result = await compactCastMemory(
      {
        story: snapshot.story,
        characters: snapshot.characters,
        messages: archive,
        memory: snapshot.memory,
        languageModel
      },
      { signal }
    );
    if (signal.aborted) return snapshot;

    const bank =
      typeof result?.bank === 'string' && result.bank.trim()
        ? result.bank.trim()
        : normalizeSessionMemory(snapshot.memory).bank;
    const memory = normalizeSessionMemory({ bank, updatedAt: Date.now() });
    const next = {
      ...snapshot,
      messages: snapshot.messages.slice(-MEMORY_KEEP_MESSAGES),
      memory,
      updatedAt: Date.now()
    };
    setSession((current) =>
      current?.id === snapshot.id
        ? { ...current, messages: next.messages, memory, updatedAt: next.updatedAt }
        : current
    );
    addLog({
      scope: 'memory',
      level: 'success',
      turn: countUserTurns(snapshot.messages),
      message: 'Memory bank compacted',
      details: {
        archivedCount,
        keptMessages: next.messages.length,
        durationMs: Math.round(performance.now() - started),
        bank: memory.bank
      }
    });
    return next;
  };

  const requestReply = async (snapshot) => {
    replyAbortRef.current?.abort();
    const controller = new AbortController();
    replyAbortRef.current = controller;
    setChatError('');
    setIsReplying(true);
    const turn = countUserTurns(snapshot.messages);
    const started = performance.now();

    addLog({
      scope: 'reply',
      level: 'info',
      turn,
      message: 'Requesting character reply',
      details: {
        endpoint: '/api/story/reply',
        request: {
          story: snapshot.story,
          characters: snapshot.characters,
          messages: snapshot.messages
        }
      }
    });

    try {
      let workingSnapshot = snapshot;
      try {
        workingSnapshot = await compactSessionMemory(snapshot, controller.signal);
      } catch (memoryError) {
        if (controller.signal.aborted) return;
        addLog({
          scope: 'memory',
          level: 'warn',
          turn,
          message: 'Could not compact memory bank; continuing with recent messages',
          details: { error: errorDetails(memoryError) }
        });
      }
      if (controller.signal.aborted) return;

      const result = await continueStory(
        {
          story: workingSnapshot.story,
          characters: workingSnapshot.characters,
          messages: workingSnapshot.messages,
          activeCharacterIds: workingSnapshot.activeCharacterIds,
          memory: workingSnapshot.memory,
          languageModel,
          imageModel
        },
        { signal: controller.signal }
      );
      if (controller.signal.aborted) return;

      const additions = [];
      if (result.narration?.trim()) {
        additions.push({
          id: makeId(),
          type: 'narration',
          text: result.narration.trim(),
          createdAt: Date.now()
        });
      }
      const castUpdatedCharacters = applyCastUpdates(
        workingSnapshot.characters,
        result.castUpdates
      );
      const updatesByCharacter = new Map();
      for (const reply of result.messages || []) {
        if (!reply?.text?.trim()) continue;
        const previousCharacter = castUpdatedCharacters.find(
          (character) => character.id === reply.characterId
        );
        const emotion = reply.emotion?.trim() || previousCharacter?.emotion || 'guarded';
        const outfit =
          typeof reply.outfit === 'string' && reply.outfit.trim()
            ? reply.outfit.trim()
            : previousCharacter?.outfit;
        updatesByCharacter.set(reply.characterId, { emotion, outfit });
        additions.push({
          id: makeId(),
          type: 'character',
          characterId: reply.characterId,
          emotion,
          text: reply.text.trim(),
          createdAt: Date.now()
        });
      }

      const nextCharacters = castUpdatedCharacters.map((character) => {
        const update = updatesByCharacter.get(character.id);
        return update
          ? { ...character, emotion: update.emotion, outfit: update.outfit }
          : character;
      });
      const nextMessages = [...workingSnapshot.messages, ...additions];
      const rawActiveCharacterIds = Array.isArray(result.activeCharacterIds)
        ? result.activeCharacterIds
        : workingSnapshot.activeCharacterIds || workingSnapshot.characters.map((character) => character.id);
      const nextActiveCharacterIds = [
        ...new Set(
          rawActiveCharacterIds.filter((id) =>
            nextCharacters.some((character) => character.id === id)
          )
        )
      ];
      const nextMemory = result.memoryUpdate?.trim()
        ? appendMemoryBank(workingSnapshot.memory, result.memoryUpdate)
        : normalizeSessionMemory(workingSnapshot.memory);

      const previousPrompt =
        workingSnapshot.story?.visualPrompt?.trim() ||
        workingSnapshot.sceneImagePrompt?.trim() ||
        '';
      const visualPrompt =
        result.visualPrompt?.trim() ||
        workingSnapshot.sceneImagePrompt?.trim() ||
        previousPrompt ||
        workingSnapshot.story?.setting ||
        '';
      const activeSet = new Set(nextActiveCharacterIds);
      const presentCharacterIds = Array.isArray(result.presentCharacterIds)
        ? [
            ...new Set(
              result.presentCharacterIds.filter(
                (id) =>
                  activeSet.has(id) &&
                  nextCharacters.some((character) => character.id === id)
              )
            )
          ]
        : nextActiveCharacterIds;
      const sceneShift = result.sceneShift === 'new-location' ? 'new-location' : 'continue';
      const environment =
        sceneShift === 'new-location' ? '' : result.environment?.trim() || '';
      const identityLocks =
        typeof result.identityLocks === 'string' && result.identityLocks.trim()
          ? result.identityLocks
          : identityLocksFor(nextCharacters, presentCharacterIds);
      const nextStory = { ...workingSnapshot.story, visualPrompt };

      setSession((current) => {
        if (!current || current.id !== snapshot.id) return current;
        return {
          ...current,
          story: nextStory,
          characters: nextCharacters,
          messages: nextMessages,
          activeCharacterIds: nextActiveCharacterIds,
          memory: nextMemory,
          sceneImagePrompt: visualPrompt,
          sceneIdentityLocks: identityLocks,
          scenePresentCharacterIds: presentCharacterIds,
          sceneEnvironment: environment,
          sceneShift,
          scenePreviousImagePrompt: previousPrompt,
          updatedAt: Date.now()
        };
      });

      addLog({
        scope: 'reply',
        level: 'success',
        turn,
        message: 'Character reply received',
        details: {
          durationMs: Math.round(performance.now() - started),
          response: result,
          visualHint: result.visualPrompt || '',
          castUpdates: result.castUpdates || [],
          memoryUpdate: result.memoryUpdate || '',
          memoryBank: nextMemory.bank,
          presentCharacterIds,
          identityLocks,
          sceneShift,
          environment,
          previousPrompt,
          nextCharacters,
          activeCharacterIds: nextActiveCharacterIds,
          nextMessages
        }
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      addLog({
        scope: 'reply',
        level: 'error',
        turn,
        message: 'Character reply failed',
        details: { durationMs: Math.round(performance.now() - started), error: errorDetails(error) }
      });
      setChatError(error?.message || 'The cast missed their cue. Try that beat again.');
    } finally {
      if (replyAbortRef.current === controller) {
        replyAbortRef.current = null;
        setIsReplying(false);
      }
    }
  };

  const handleSend = (body) => {
    if (!session || isReplying) return;
    const userMessage = {
      id: makeId(),
      type: 'user',
      text: body,
      createdAt: Date.now()
    };
    const snapshot = {
      ...session,
      messages: [...session.messages, userMessage],
      updatedAt: Date.now()
    };
    setSession(snapshot);
    setChatError('');
    requestReply(snapshot);
  };

  const handleRetry = () => {
    if (!session || isReplying) return;
    const last = session.messages[session.messages.length - 1];
    if (last?.type !== 'user') return;
    requestReply(session);
  };

  const handleNewStory = () => {
    createAbortRef.current?.abort();
    createAbortRef.current = null;
    replyAbortRef.current?.abort();
    replyAbortRef.current = null;
    setIsReplying(false);
    setChatError('');
    setCreateError('');
    setLogs([]);
    setSession(null);
    setDraft('');
    setSettingsOpen(false);
    clearSession();
    setView('home');
    window.scrollTo({ top: 0, behavior: 'auto' });
  };

  const handleImageModelChange = (nextModel) => {
    setImageModel(nextModel);
    saveImageModel(nextModel);
    addLog({
      scope: 'settings',
      level: 'info',
      message: 'Image generation model changed',
      details: { imageModel: nextModel }
    });
  };

  const handleReferenceImageChange = (nextReference) => {
    const next = nextReference?.url
      ? { url: nextReference.url, name: nextReference.name || '' }
      : { url: '', name: '' };
    setReferenceImage(next);
    saveReferenceImage(next);
    addLog({
      scope: 'settings',
      level: 'info',
      message: next.url ? 'Reference image uploaded' : 'Reference image cleared',
      details: next.url ? { url: next.url, name: next.name } : {}
    });
  };

  const handleLanguageModelChange = (nextModel) => {
    setLanguageModel(nextModel);
    saveLanguageModel(nextModel);
    addLog({
      scope: 'settings',
      level: 'info',
      message: 'Language model changed',
      details: { languageModel: nextModel }
    });
  };

  const settingsPanel = (
    <SettingsPanel
      open={settingsOpen}
      imageModel={imageModel}
      onImageModelChange={handleImageModelChange}
      languageModel={languageModel}
      onLanguageModelChange={handleLanguageModelChange}
      referenceImage={referenceImage}
      onReferenceImageChange={handleReferenceImageChange}
      onClose={() => setSettingsOpen(false)}
    />
  );

  if (view === 'creating') {
    return <Generating blueprint={draft} onCancel={handleCancelCreate} />;
  }

  if (view === 'chat' && session) {
    return (
      <>
        <Chat
          session={session}
          onSend={handleSend}
          onNewStory={handleNewStory}
          isReplying={isReplying}
          error={chatError}
          onRetry={handleRetry}
          onDismissError={() => setChatError('')}
          logs={logs}
          onClearLogs={() => setLogs([])}
          onLog={addLog}
          imageModel={imageModel}
          inputImageUrl={imageModelNeedsReference(imageModel) ? referenceImage.url : ''}
          languageModel={languageModel}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        {settingsPanel}
      </>
    );
  }

  return (
    <>
      <Landing
        draft={draft}
        onDraftChange={setDraft}
        onSubmit={handleCreate}
        error={createError}
        autoFocus={false}
        onOpenSettings={() => setSettingsOpen(true)}
      />
      {settingsPanel}
    </>
  );
}
