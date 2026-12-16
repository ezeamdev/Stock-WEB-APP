firebase.initializeApp({
  apiKey: "AIzaSyAfwKjywvjqebDg9bX1Z6UGB2CZEbcSl5o",
  authDomain: "todopuros-stock.firebaseapp.com",
  projectId: "todopuros-stock",
  storageBucket: "todopuros-stock.firebasestorage.app",
  messagingSenderId: "185446759679",
  appId: "1:185446759679:web:ee7554b376d6852c8060ca"
});
const fbAuth = firebase.auth();
const fbDb  = firebase.firestore();
const fbStorage = firebase.storage();
const fbProvider = new firebase.auth.GoogleAuthProvider();

fbAuth.onAuthStateChanged(async user => {
  if (user) {
    const loginButton = document.getElementById("login-btn");
    const authError = document.getElementById("auth-error");
    loginButton.disabled = true;
    loginButton.innerHTML = '<i class="ti ti-loader-2"></i> Verificando acceso...';
    try {
      const profileSnap = await fbDb.collection("userProfiles").doc(user.uid).get();
      const profile = profileSnap.exists ? profileSnap.data() : null;
      if (!profile || profile.enabled !== true || !["admin", "viewer"].includes(profile.role)) {
        throw new Error("Tu cuenta todavía no tiene un perfil habilitado. Contactá al administrador.");
      }

      window._userRole = profile.role;
      window._currentUser = {
        uid: user.uid,
        email: user.email,
        name: user.displayName || user.email,
        role: profile.role,
      };
      document.body.classList.toggle("viewer-mode", profile.role === "viewer");
      document.getElementById("user-name").textContent = user.displayName || user.email;
      document.getElementById("user-role-label").textContent =
        profile.role === "viewer" ? "Solo lectura" : "Administrador";
      document.getElementById("user-role-label").style.display = "inline-block";
      const avatar = document.getElementById("user-avatar");
      avatar.style.display = user.photoURL ? "block" : "none";
      if (user.photoURL) avatar.src = user.photoURL;
      document.getElementById("auth-signout-btn").style.display = "none";
      authError.style.display = "none";

      renderSandboxUI();
      if (profile.role === "admin") await runMigrations();
      await loadFromFirebase();
      document.getElementById("auth-screen").style.display = "none";
      document.getElementById("app-content").style.display = "block";
      if (profile.role === "viewer") {
        switchView("inventario");
        renderInventarioTable();
      } else {
        renderDashboard();
      }
    } catch (error) {
      window._userRole = null;
      window._currentUser = null;
      document.body.classList.remove("viewer-mode");
      document.getElementById("app-content").style.display = "none";
      document.getElementById("auth-screen").style.display = "flex";
      authError.textContent = error.message || "No se pudo verificar tu perfil. Contactá al administrador.";
      authError.style.display = "block";
      document.getElementById("auth-signout-btn").style.display = "inline-flex";
      console.error("[auth] No se pudo verificar el perfil:", error.code, error.message);
    } finally {
      loginButton.disabled = false;
      loginButton.innerHTML = '<i class="ti ti-brand-google"></i> Ingresar con Google';
    }
  } else {
    window._userRole = null;
    window._currentUser = null;
    document.body.classList.remove("viewer-mode");
    document.getElementById("auth-screen").style.display = "flex";
    document.getElementById("app-content").style.display = "none";
    document.getElementById("user-role-label").style.display = "none";
    document.getElementById("auth-signout-btn").style.display = "none";
    document.getElementById("auth-error").style.display = "none";
    state.inventario = {};
    state.importLog = [];
    state.ventas = [];
    state.ventasAll = [];
    state.snapshots = [];
    state.compras = [];
    state.ajustes = [];
    state.kardex = [];
    state.muebles = [];
    state.muebleMovimientos = [];
  }
});

function signInWithGoogle() {
  const btn = document.getElementById("login-btn");
  btn.disabled = true;
  btn.innerHTML = '<i class="ti ti-loader-2"></i> Conectando...';
  fbAuth.signInWithPopup(fbProvider).catch(e => {
    btn.disabled = false;
    btn.innerHTML = '<i class="ti ti-brand-google"></i> Ingresar con Google';
    if (e.code !== "auth/popup-closed-by-user") alert("Error al iniciar sesión: " + e.message);
  });
}
function signOutUser() {
  if (confirm("¿Cerrar sesión?")) fbAuth.signOut();
}

// ═══════════════════════════════════════════════════════════════════
// MODO SANDBOX
// ═══════════════════════════════════════════════════════════════════
// Cuando está activo, TODAS las lecturas y escrituras se redirigen a
// colecciones con prefijo "sandbox_" — completamente aisladas de producción.
// El toggle persiste en localStorage (por dispositivo, no por usuario).
const SANDBOX_LS_KEY = 'todopuros_sandbox_mode';

function isSandboxMode() {
  try { return localStorage.getItem(SANDBOX_LS_KEY) === '1'; } catch(e) { return false; }
}

function setSandboxMode(on) {
  try { localStorage.setItem(SANDBOX_LS_KEY, on ? '1' : '0'); } catch(e) {}
}

/**
 * Reemplazo de fbDb.collection(name) que respeta el modo Sandbox.
 * USAR SIEMPRE fbCol('ventas') EN VEZ DE fbDb.collection('ventas')
 * en todo código nuevo. El código legacy con fbDb.collection() directo
 * sigue funcionando (apunta a producción) — se migra gradualmente.
 */
// El modo explícito permite verificar ambos ruteos sin cambiar la preferencia local.
function fbCol(name, sandboxMode = isSandboxMode()) {
  const prefix = sandboxMode ? 'sandbox_' : '';
  return fbDb.collection(prefix + name);
}
function fbDocRef(name, id) {
  return fbCol(name).doc(id);
}

/** Actualiza el botón y banner visual según el modo actual */
function renderSandboxUI() {
  const on  = isSandboxMode();
  const btn = document.getElementById('sandbox-toggle');
  const ban = document.getElementById('sandbox-banner');
  if (btn) {
    btn.textContent = on ? '🧪 SANDBOX (activo)' : '🏭 Producción';
    btn.style.background = on ? 'var(--orange)' : 'var(--bg-secondary)';
    btn.style.color = on ? '#fff' : 'var(--text-secondary)';
    btn.style.border = on ? '1px solid var(--orange)' : '1px solid var(--border)';
  }
  if (ban) ban.style.display = on ? 'block' : 'none';
}

/**
 * Cambia entre modo Sandbox y Producción.
 * Recarga todos los datos desde la colección correspondiente —
 * NUNCA mezcla datos de ambos entornos en memoria.
 */
async function toggleSandboxUI() {
  const next = !isSandboxMode();
  const msg = next
    ? '¿Activar modo SANDBOX?\n\nVas a trabajar sobre una base de datos aislada de pruebas. Nada de lo que hagas va a afectar producción.'
    : '¿Volver a modo PRODUCCIÓN?\n\nVas a trabajar sobre los datos reales del negocio.';
  if (!confirm(msg)) return;

  setSandboxMode(next);
  renderSandboxUI();
  showSyncStatus(next ? 'Cargando Sandbox…' : 'Cargando Producción…', 'loading');

  // Recargar TODO el estado desde el entorno correspondiente
  await loadFromFirebase();
  renderDashboard();
  alert(next
    ? '✓ Modo Sandbox activado. Trabajando sobre datos de prueba.'
    : '✓ Modo Producción activado. Trabajando sobre datos reales.');
}
