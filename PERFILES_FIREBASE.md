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

Las cuentas sin perfil habilitado no pueden abrir la aplicación. Los perfiles
`viewer` solo pueden leer `data/main` en Firestore; no pueden leer las demás
colecciones ni escribir en ninguna colección. Como el esquema actual guarda el
inventario y el log de importaciones en el mismo documento, las reglas permiten
leer ese documento completo. La app no muestra ni conserva el log para viewers.
La interfaz limita además su navegación a Inventario y oculta controles
administrativos y accesos al historial de movimientos.

Los cambios de perfiles se administran desde Firebase Console; la aplicación no
permite que usuarios se asignen o eleven su propio rol.
