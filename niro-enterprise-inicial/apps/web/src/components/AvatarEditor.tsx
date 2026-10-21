import { ChangeEvent, useRef, useState } from 'react';
import { apiDelete, apiUpload, ApiError } from '../lib/api';
import { initials } from '../lib/format';
import { Ui } from './Ui';
import '../styles/profile.css';

export type ProfileResponse = { profile: { id: string; name: string; avatarUrl: string | null } };

/** Foto de perfil con vista previa: subir (JPG, PNG, WEBP o GIF, hasta 5 MB) o quitar. */
export function AvatarEditor({
  name,
  avatarUrl,
  endpoint,
  canRemove = Boolean(avatarUrl),
  onChange
}: {
  name: string;
  avatarUrl: string | null | undefined;
  /** /api/org/profile/avatar (mi foto) o /api/org/profile/users/:id/avatar (la de otra persona). */
  endpoint: string;
  canRemove?: boolean;
  onChange: (avatarUrl: string | null) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    if (file.size > 5 * 1024 * 1024) { setError('La foto no puede superar 5 MB'); return; }
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      const res = await apiUpload<ProfileResponse>(endpoint, form);
      onChange(res.profile.avatarUrl);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo subir la foto');
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setError(null);
    try {
      const res = await apiDelete<ProfileResponse>(endpoint);
      onChange(res.profile.avatarUrl);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo quitar la foto');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="avatar-editor">
      <div className="avatar-editor-photo">
        {avatarUrl ? <img src={avatarUrl} alt={`Foto de ${name}`} /> : <span>{initials(name)}</span>}
        {busy && <i className="avatar-editor-busy" />}
      </div>
      <div className="avatar-editor-actions">
        <input ref={inputRef} type="file" accept="image/jpeg,image/png,image/webp,image/gif" style={{ display: 'none' }} onChange={onFile} />
        <button type="button" className="btn secondary small" disabled={busy} onClick={() => inputRef.current?.click()}>
          <Ui name="image" size={14} /> {avatarUrl ? 'Cambiar foto' : 'Subir foto'}
        </button>
        {canRemove && (
          <button type="button" className="btn ghost small" disabled={busy} onClick={() => { void remove(); }}>
            <Ui name="trash" size={14} /> Quitar
          </button>
        )}
        <small>JPG, PNG o WEBP, hasta 5 MB. La ve todo tu equipo.</small>
        {error && <small className="avatar-editor-error">{error}</small>}
      </div>
    </div>
  );
}
