type SignupInfo = { wabaId: string; phoneNumberId?: string };
type Facebook = { init: (options: unknown) => void; login: (callback: (result: { authResponse?: { code?: string } }) => void, options: unknown) => void };
declare global { interface Window { FB?: Facebook; fbAsyncInit?: () => void } }
let sdkPromise: Promise<void> | null = null;
export function loadMetaSdk(appId: string, version: string): Promise<void> {
  if (sdkPromise) return sdkPromise;
  sdkPromise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Meta no respondió. Revisá la conexión y reintentá.')), 15000);
    const initialize = () => {
      try { if (!window.FB) throw new Error('SDK no disponible.'); window.FB.init({ appId, autoLogAppEvents: false, xfbml: false, version }); clearTimeout(timer); resolve(); }
      catch (error) { clearTimeout(timer); reject(error); }
    };
    if (window.FB) { initialize(); return; }
    window.fbAsyncInit = initialize;
    document.getElementById('facebook-jssdk')?.remove();
    const script = document.createElement('script');
    script.id = 'facebook-jssdk'; script.src = 'https://connect.facebook.net/es_LA/sdk.js'; script.async = true;
    script.onerror = () => { clearTimeout(timer); reject(new Error('No se pudo cargar Meta. Revisá bloqueadores y conexión.')); };
    document.body.appendChild(script);
  }).catch(error => { sdkPromise = null; throw error; });
  return sdkPromise;
}
/** Both completion signals can arrive in either order; never reuse a previous session. */
export function launchMetaCoexistence(configId: string): { result: Promise<SignupInfo & { code: string }>; cancel: () => void } {
  let cancel = () => {};
  const result = new Promise<SignupInfo & { code: string }>((resolve, reject) => {
    let info: SignupInfo | null = null;
    let code = '';
    let finished = false;
    const cleanup = () => { clearTimeout(timer); window.removeEventListener('message', onMessage); };
    const fail = (message: string) => { if (finished) return; finished = true; cleanup(); reject(new Error(message)); };
    const complete = () => { if (!finished && info && code) { finished = true; cleanup(); resolve({ ...info, code }); } };
    const onMessage = (event: MessageEvent) => {
      if (!['https://www.facebook.com', 'https://web.facebook.com'].includes(event.origin)) return;
      try {
        const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (data?.type !== 'WA_EMBEDDED_SIGNUP') return;
        if (['CANCEL', 'ERROR'].includes(data.event)) { fail(data.data?.error_message || 'La conexión se canceló en Meta. Podés volver a intentarlo.'); return; }
        if (data.event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' && data.data?.waba_id) {
          info = { wabaId: String(data.data.waba_id), phoneNumberId: data.data.phone_number_id ? String(data.data.phone_number_id) : undefined };
          complete();
        } else if (data.event === 'FINISH') {
          fail('Meta finalizó el flujo estándar, no el de coexistencia. No elimines tu WhatsApp Business; revisá la configuración de la app con soporte.');
        }
      } catch { /* unrelated messages */ }
    };
    const timer = setTimeout(() => fail('La conexión no finalizó. Cerrá la ventana de Meta y volvé a intentar.'), 300000);
    cancel = () => fail('Conexión cancelada.');
    window.addEventListener('message', onMessage);
    if (!window.FB) { fail('La conexión con Meta aún no está lista.'); return; }
    try {
      window.FB.login(response => {
        if (!response.authResponse?.code) { fail('Meta no autorizó la conexión. No se modificó tu número en Niro.'); return; }
        code = response.authResponse.code; complete();
      }, { config_id: configId, response_type: 'code', override_default_response_type: true, extras: { setup: {}, featureType: 'whatsapp_business_app_onboarding', sessionInfoVersion: '3' } });
    } catch { fail('No se pudo abrir Meta. Permití ventanas emergentes y volvé a intentar.'); }
  });
  return { result, cancel: () => cancel() };
}
