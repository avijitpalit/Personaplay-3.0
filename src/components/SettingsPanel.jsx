import { useEffect, useRef, useState } from 'react';
import { Bot, Image, ImageUp, LoaderCircle, Settings, Trash2, Upload, X } from 'lucide-react';
import { IMAGE_MODELS, getImageModel } from '../lib/imageModels.js';
import { LANGUAGE_MODELS, getLanguageModel } from '../lib/languageModels.js';
import { uploadReferenceImage } from '../lib/api.js';

const ALLOWED_UPLOAD_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/bmp'];
const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_COMPRESS_THRESHOLD = 3.5 * 1024 * 1024;
const UPLOAD_MAX_EDGE = 2048;

async function prepareReferenceImage(file) {
  if (file.size <= UPLOAD_COMPRESS_THRESHOLD || typeof createImageBitmap !== 'function') {
    return file;
  }
  try {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, UPLOAD_MAX_EDGE / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext('2d');
    if (!context) {
      bitmap.close?.();
      return file;
    }
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    let blob = null;
    for (const quality of [0.88, 0.76, 0.62]) {
      blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
      if (blob && blob.size <= UPLOAD_COMPRESS_THRESHOLD) break;
    }
    if (!blob || blob.size >= file.size) return file;
    const baseName = (file.name || 'reference').replace(/\.[^.]+$/, '') || 'reference';
    return new File([blob], `${baseName}.jpg`, { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

export default function SettingsPanel({
  open,
  imageModel,
  onImageModelChange,
  languageModel,
  onLanguageModelChange,
  referenceImage,
  onReferenceImageChange,
  onClose
}) {
  const closeRef = useRef(null);
  const fileInputRef = useRef(null);
  const onCloseRef = useRef(onClose);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState('');
  const selected = getImageModel(imageModel);
  const selectedLanguage = getLanguageModel(languageModel);
  const referenceUrl = referenceImage?.url || '';
  const referenceName = referenceImage?.name || '';

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    setUploadError('');
  }, [open, selected.id]);

  const handleFileChange = async (event) => {
    const input = event.target;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    if (file.size === 0) {
      setUploadError('That image file is empty.');
      return;
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      setUploadError('Keep the reference image under 20 MB.');
      return;
    }
    if (file.type && !ALLOWED_UPLOAD_TYPES.includes(file.type.toLowerCase())) {
      setUploadError('Choose a JPEG, PNG, WebP, or BMP image.');
      return;
    }

    setUploading(true);
    setUploadError('');
    try {
      const prepared = await prepareReferenceImage(file);
      const result = await uploadReferenceImage(prepared);
      if (!result?.url) throw new Error('The upload response did not include an image link.');
      const name =
        prepared !== file
          ? `${(file.name || 'reference').replace(/\.[^.]+$/, '')}.jpg`
          : file.name || result.fileName || 'reference';
      onReferenceImageChange?.({ url: result.url, name });
    } catch (error) {
      setUploadError(error?.message || 'The reference image could not be uploaded.');
    } finally {
      setUploading(false);
    }
  };

  const clearReferenceImage = () => {
    setUploadError('');
    onReferenceImageChange?.({ url: '', name: '' });
  };

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event) => {
      if (event.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKeyDown);
    const timer = window.setTimeout(() => closeRef.current?.focus(), 40);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  if (!open) return null;

  return (
    <div className="settings-layer">
      <div className="settings-layer__scrim" onClick={onClose} aria-hidden="true" />
      <section
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
      >
        <header className="settings-panel__header">
          <div>
            <span className="settings-panel__eyebrow">
              <Settings size={13} aria-hidden="true" />
              Preferences
            </span>
            <h2 id="settings-title">Settings</h2>
          </div>
          <button ref={closeRef} className="settings-panel__close" type="button" onClick={onClose} aria-label="Close settings">
            <X size={17} aria-hidden="true" />
          </button>
        </header>

        <div className="settings-panel__body">
          <div className="settings-field">
            <div className="settings-field__label-row">
              <label htmlFor="language-model-select">
                <Bot size={14} aria-hidden="true" />
                Language model
              </label>
              <span className="settings-field__value">{selectedLanguage.provider}</span>
            </div>
            <select
              id="language-model-select"
              className="settings-select"
              value={selectedLanguage.id}
              onChange={(event) => onLanguageModelChange(event.target.value)}
            >
              {LANGUAGE_MODELS.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label}
                </option>
              ))}
            </select>
            <p className="settings-field__help">{selectedLanguage.description}</p>
          </div>

          <div className="settings-field">
            <div className="settings-field__label-row">
              <label htmlFor="image-model-select">
                <Image size={14} aria-hidden="true" />
                Image generation model
              </label>
              <span className="settings-field__value">{selected.provider}</span>
            </div>
            <select
              id="image-model-select"
              className="settings-select"
              value={selected.id}
              onChange={(event) => onImageModelChange(event.target.value)}
            >
              {IMAGE_MODELS.map((model) => (
                <option key={model.id} value={model.id}>
                  {model.label}
                </option>
              ))}
            </select>
            <p className="settings-field__help">{selected.description}</p>
            {selected.provider === 'RunPod' && (
              <p className="settings-field__help settings-field__help--warn">
                RunPod requires <code>RUNPOD_API_KEY</code> on the server and may wait in a queue.
              </p>
            )}
            {selected.requiresReferenceImage && (
              <div className="settings-reference">
                <div className="settings-reference__row">
                  <span className="settings-reference__label">
                    <ImageUp size={13} aria-hidden="true" />
                    Input reference
                  </span>
                  {referenceUrl && !uploading && (
                    <button
                      className="settings-reference__remove"
                      type="button"
                      onClick={clearReferenceImage}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                      Remove
                    </button>
                  )}
                </div>

                {referenceUrl ? (
                  <div className="settings-reference__preview">
                    <img
                      className="settings-reference__thumb"
                      src={referenceUrl}
                      alt="Uploaded reference for MiniMax H3 Image Edit"
                    />
                    <div className="settings-reference__meta">
                      <span className="settings-reference__name">{referenceName || 'Reference image'}</span>
                      <span className="settings-reference__hint">Sent as &lt;Picture 1&gt;</span>
                    </div>
                    <button
                      className="settings-reference__button"
                      type="button"
                      onClick={() => fileInputRef.current?.click()}
                      disabled={uploading}
                    >
                      {uploading ? (
                        <LoaderCircle className="settings-reference__spinner" size={13} aria-hidden="true" />
                      ) : (
                        <Upload size={13} aria-hidden="true" />
                      )}
                      {uploading ? 'Uploading…' : 'Replace'}
                    </button>
                  </div>
                ) : (
                  <button
                    className="settings-reference__drop"
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    disabled={uploading}
                  >
                    {uploading ? (
                      <LoaderCircle className="settings-reference__spinner" size={15} aria-hidden="true" />
                    ) : (
                      <Upload size={15} aria-hidden="true" />
                    )}
                    <span>{uploading ? 'Uploading reference image…' : 'Choose an image'}</span>
                    <small>JPEG, PNG, WebP, or BMP · up to 20 MB</small>
                  </button>
                )}

                <input
                  ref={fileInputRef}
                  className="settings-reference__input"
                  type="file"
                  accept="image/jpeg,image/png,image/webp,image/bmp"
                  onChange={handleFileChange}
                  tabIndex={-1}
                  aria-hidden="true"
                />
                {uploadError && (
                  <p className="settings-field__help settings-field__help--warn" role="alert">
                    {uploadError}
                  </p>
                )}
                <p className="settings-field__help">
                  MiniMax H3 Image Edit uses this image as its input reference and applies the scene
                  prompt to it.
                </p>
              </div>
            )}
          </div>

          <p className="settings-note">
            Choices are saved on this device. The language model applies to the next story or reply;
            switching the image model repaints the current scene with the same prompt and identity locks.
          </p>
        </div>
      </section>
    </div>
  );
}
