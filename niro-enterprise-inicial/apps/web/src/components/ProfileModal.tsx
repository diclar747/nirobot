import { FormEvent, useEffect, useState } from 'react';
import { apiGet, apiPatch, ApiError } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { useAlerts } from '../context/AlertContext';
import { Modal } from './Modal';
import { AvatarEditor } from './AvatarEditor';

type Profile = { id: string; name: string; email: string; phone: string | null; role: string; avatarUrl: string | null };

/** Mi perfil: foto, nombre y teléfono de la persona que está usando Niro (agentes incluidos). */
export function ProfileModal({ onClose }: { onClose: () => void }) {
  const { refreshMe } = useAuth();
  const { notify } = useAlerts();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiGet<{ profile: Profile }>('/api/org/profile')
      .then(({ profile: p }) => { setProfile(p); setName(p.name); setPhone(p.phone || ''); })
      .catch(() => setError('No se pudo cargar tu perfil'));
  }, []);

  async function save(event: FormEvent) {
    event.preventDefault();
    setSaving(true);
    setError(null);
    try {
      await apiPatch('/api/org/profile', { name: name.trim(), phone: phone.trim() ? phone.trim().replace(/[\s-]/g, '') : null });
      await refreshMe();
      notify('Perfil actualizado', { tone: 'success' });
      onClose();
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'No se pudo guardar el perfil');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="Mi perfil" onClose={onClose}>
      {error && <div className="alert error">{error}</div>}
      {!profile ? (
        <p style={{ color: 'var(--text-dim)' }}>Cargando…</p>
      ) : (
        <form onSubmit={save}>
          <AvatarEditor
            name={name || profile.name}
            avatarUrl={profile.avatarUrl}
            endpoint="/api/org/profile/avatar"
            onChange={(avatarUrl) => { setProfile({ ...profile, avatarUrl }); void refreshMe(); }}
          />
          <div className="field">
            <label htmlFor="profile-name">Nombre</label>
            <input id="profile-name" className="input" required minLength={2} maxLength={80} value={name} onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="profile-phone">WhatsApp</label>
            <input id="profile-phone" className="input" type="tel" placeholder="Ej: 595981234567" value={phone} onChange={(e) => setPhone(e.target.value)} />
          </div>
          {/* Las cuentas creadas con el QR de WhatsApp tienen un correo interno (@niro.local): no se muestra. */}
          {!profile.email.endsWith('@niro.local') && (
            <div className="field">
              <label>Correo</label>
              <input className="input" value={profile.email} disabled />
            </div>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn secondary" onClick={onClose}>Cancelar</button>
            <button type="submit" className="btn" disabled={saving}>{saving ? 'Guardando…' : 'Guardar'}</button>
          </div>
        </form>
      )}
    </Modal>
  );
}
