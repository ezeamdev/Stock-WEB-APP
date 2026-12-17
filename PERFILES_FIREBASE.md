# Perfiles de acceso

La aplicación reconoce perfiles guardados en Firestore en `userProfiles/{uid}`:

```json
{
  "role": "viewer",
  "enabled": true
}
```

Valores permitidos para `role`: `admin` y `viewer`. El UID es el identificador de
la cuenta en Firebase Authentication, no el correo electrónico.

## Configuración inicial

1. Publica el contenido de `firestore.rules` en las reglas de Cloud Firestore.
2. Las cuentas de la lista de correos autorizados que no tengan perfil siguen
   siendo administradoras, para conservar el acceso actual.
3. En Firebase Authentication, copia el UID de cada usuario que deba tener
   acceso de solo lectura. En Firestore, crea `userProfiles/{UID}` con
   `role: "viewer"` y `enabled: true`.
4. Si una cuenta de la lista actual pasa a ser viewer, su perfil `viewer`
   reemplaza su rol administrador.
5. Para revocar una cuenta viewer, cambia `enabled` a `false` o elimina su
   perfil desde Firebase Console.

Para administrar perfiles no incluidos en la lista de correos autorizados,
edita esa lista en `firestore.rules` para concederles permisos de administrador.
Los perfiles viewer se asignan por UID y no necesitan agregarse a la lista.

Las cuentas sin perfil habilitado no pueden abrir la aplicación. Después de la
migración de almacenamiento, los perfiles `viewer` pueden leer los documentos de
`inventario` y el indicador técnico de `data/meta`; no pueden leer el log ni
otras colecciones, ni escribir. Antes de completar la migración, las reglas
mantienen temporalmente la lectura de `data/main` para que siga funcionando el
esquema anterior. La interfaz limita además su navegación a Inventario y oculta
controles administrativos y accesos al historial de movimientos.

Los cambios de perfiles se administran desde Firebase Console; la aplicación no
permite que usuarios se asignen o eleven su propio rol.

## Migrar el inventario a documentos separados

La migración mueve cada artículo a `inventario/item_{codigo-codificado}` y deja
en `data/main` solo `importLog` y `updatedAt`. Los snapshots nuevos también
separan sus artículos en subdocumentos. La app verifica el contenido antes de
retirar el mapa antiguo y crea una copia recuperable del inventario. Los
guardados de más de 400 artículos usan un bloqueo temporal; si falla un lote,
la app intenta revertir los anteriores y avisa si la reversión requiere revisión
manual.

Para realizar el corte:

1. Publica primero estas reglas de `firestore.rules` desde Firebase Console →
   Firestore Database → Rules.
2. Despliega la versión nueva de la app.
3. Cerrá la app en los demás dispositivos y entrá como administrador.
4. Abrí **Versiones guardadas del stock** → **Diagnóstico del inventario** y
   elegí **Migrar y verificar Producción + Sandbox**.
5. Esperá la confirmación. Si una verificación falla, `data/main` se conserva;
   el botón permite reanudar la migración.
6. Probá Inventario con un perfil viewer y guardá un cambio controlado como
   administrador.

Al comenzar cada entorno, las reglas pausan las escrituras antiguas a `data/main`
para evitar cambios durante la copia. No borres manualmente `data/main` ni los
documentos de la colección `inventario`.
