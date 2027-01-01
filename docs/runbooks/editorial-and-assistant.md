# Editor, automatización y asistente del portafolio

El frontend Angular y este repositorio contienen los componentes activos. El repositorio `LynxPardelle/portfolioLynxPardelle` conserva el backend histórico de Dokploy y su historial. La API pública activa es la Lambda detrás de API Gateway.

## Despliegue y alta del editor

1. Ejecutar las pruebas de Node y Python, empaquetar con `python scripts/package-assistant.py` y sintetizar CDK. En Windows se puede pasar la ruta de `uv.exe` al script para usar los certificados del sistema. Promover por `dev`, `tst` y `prod` con el artefacto Angular del mismo entorno.
2. Usar el `EditorialUserPoolId` de cada stack API para crear la cuenta del propietario con `admin-create-user` y añadirla al grupo `admin`. Abrir `/admin` en el navegador, iniciar sesión con el correo y la contraseña temporal de la invitación, elegir una contraseña definitiva y registrar el QR de Cognito en una aplicación TOTP. Las cuentas que solo gestionan el blog pertenecen al grupo `editor`.
3. En Windows, ejecutar `pwsh -File scripts/editorial/Set-IngestCredential.ps1 -Environment prod`. La credencial se cifra para el usuario local mediante DPAPI. Ejecutar el mismo comando rota la credencial y revoca la anterior.
4. Probar un envío privado con `pwsh -File scripts/editorial/Send-Draft.ps1 -Environment dev -Path <draft.json>`. Volver a enviarlo y comprobar que aparece un solo borrador en `/admin/blog`. Publicar una revisión manual de prueba y retirarla después de confirmar que el enlace público funciona.

## Sesión compartida y próximos módulos administrativos

- `/admin/blog` y `/admin/settings` comparten el cliente Cognito, el flujo OAuth con PKCE y la sesión Angular en memoria. `/admin/blog` también recibe el retorno de Cognito. El enlace antiguo `/auth` abre la misma área. Cada entorno mantiene su propio pool.
- `editor` gestiona borradores, publicaciones y la beta del asistente. `admin` hereda ese acceso y configura la publicación automática. API Gateway valida el token y cada Lambda comprueba el grupo para las operaciones que atiende.
- `/admin/content` permite al administrador editar el titular y el resumen profesional, las introducciones de los casos, el logotipo y el fondo. También permite crear, editar, ordenar y eliminar sitios, obras, videos, álbumes y canciones. Los campos multimedia seleccionan un archivo de la biblioteca de AWS. El detalle del historial profesional del CV se mantiene versionado en el frontend.
- Las escrituras van a `/api/admin/content` con el mismo autorizador JWT. La Lambda comprueba el grupo `admin`, acepta campos definidos por colección y rechaza versiones anteriores del registro. La API pública conserva su acceso de lectura.

## Pruebas editoriales privadas

La categoría `test` o una etiqueta exacta `test` o `prueba` restringe el artículo a administradores. Los administradores pueden guardar, previsualizar y eliminar esos borradores desde el editor. AWS bloquea su publicación y excluye esas marcas en las lecturas públicas y en el asistente. Si un artículo publicado se convierte en prueba, guardar retira la versión pública en la misma operación.

## Automatización de Desktop

Configurar una tarea local los lunes, miércoles y viernes a las 09:00, hora de Ciudad de México. Usar un directorio de trabajo para el buzón fuera de Git. Mantener la app abierta y el equipo despierto en esa ventana.

El borrador JSON contiene `slug`, `category`, `eventDate`, `sources`, `es` y `en`. Cada idioma contiene `title` y `markdown`. Usar `technology`, una fecha ISO y al menos dos enlaces primarios HTTPS. El slug representa el tema estable. Reutilizar el mismo archivo en un reintento. El comando de envío confirma el identificador sin mostrar la credencial.

La opción de publicación automática aparece después de seis aprobaciones consecutivas. El publicador aplica un máximo de tres artículos de origen Desktop por semana y solo considera artículos con fecha del hecho en los últimos siete días. Las revisiones manuales pueden guardarse y publicarse desde el editor.

## Publicación revisada y SEO (autorización del 28 de noviembre de 2026)

El propietario cambió el objetivo de la automatización: crear y publicar artículos bilingües que ayuden a recibir oportunidades de Cloud/AWS y desarrollo Full Stack con Angular, Node.js y Python. La revisión editorial ocurre en la misma ejecución y ya está autorizada la publicación posterior. Esta sección sustituye la restricción anterior de entregar únicamente borradores. No habilitar el publicador legado sin revisión ni modificar su política de seis aprobaciones.

Se mantiene un máximo de un artículo por ejecución y tres nuevas publicaciones revisadas por semana. Priorizar guías prácticas, decisiones de arquitectura y casos de uso; las noticias requieren un hecho de los últimos siete días. El contenido evergreen usa documentación vigente y conserva las fechas de los hechos. Dos fuentes primarias distintas, atribución de casos de terceros y separación entre evidencia e interpretación siguen siendo obligatorias. No inventar experiencia del autor ni resultados.

La credencial de `Send-Draft.ps1` solo permite ingesta. Para publicar contenido revisado se usa la identidad IAM administrativa local ya autorizada; el script no obtiene ni falsifica una sesión Cognito. Mantiene el origen, slug y huella de ingesta, comprueba la revisión esperada, escribe borrador y artículo en una transacción y conserva el estado anterior en un registro `REVIEW#`. Un reintento idéntico no vuelve a publicar.

El JSON revisado añade al contrato existente `expectedVersion` (versión actual, o 0 para uno nuevo), `seo.es.description`, `seo.en.description` (texto de 50 a 200 caracteres), y `review` con `passed`, `intent` y `checkedAt`. Guardarlo separado de los originales de `.editorial-outbox/sent`.

```powershell
node --use-system-ca portfolioLynxPardelle-aws-infra/scripts/editorial/Publish-ReviewedArticle.js --environment prod --path <JSON-revisado>
node --use-system-ca portfolioLynxPardelle-aws-infra/scripts/editorial/Publish-ReviewedArticle.js --environment prod --path <JSON-revisado> --publish
node --use-system-ca portfolioLynxPardelle-aws-infra/scripts/editorial/Sync-PublicSitemap.js --publish
```

El primer comando valida sin escribir; el segundo publica. La excepción `--backfill-2026-11-28` cubre exclusivamente los ocho borradores pendientes que el propietario pidió publicar en esa fecha y no se usa en ejecuciones recurrentes. Las muestras `test`/`prueba` permanecen privadas.

Antes de publicar, revisar intención de búsqueda, respuesta inicial, contenido útil, fuentes, descripciones en ambos idiomas y enlaces contextuales al CV y proyectos. Después comprobar HTTP 200, contenido en HTML SSR y DOM hidratado, título y descripción específicos, canonical propio, hreflang, robots indexable, autor y fechas visibles, y `BlogPosting` coherente. Regenerar el sitemap público con ambas versiones de cada artículo y verificar la aparición en el blog y la API. El sitemap es un archivo generado que se refresca dentro del prefijo estático activo; el script descubre ese prefijo desde SSM, conserva una copia previa y solicita invalidación de CloudFront. Una publicación parcial debe repararse antes de generar otro artículo. Accesibilidad pública y marcado correcto no demuestran indexación, posicionamiento ni citas en motores generativos.

## Beta y apertura pública

1. Desplegar con `ASSISTANT_ENABLED=1` y crear un valor aleatorio de 32 bytes en el parámetro `SecureString` `/portfolio/<entorno>/assistant/ip-salt`. Mantenerlo fuera de Git. Actualizar `/portfolio/<entorno>/assistant/status` a `beta` y probar desde el editor autenticado. El valor inicial es `paused`.
2. Invocar `portfolio-<entorno>-assistant-indexer` en `dev` y `tst` después de publicar un artículo de prueba. Esperar a que termine la ingesta de Knowledge Bases. Producción actualiza el índice cada 30 minutos.
3. Desplegar `AssistantEdge` en producción con `ASSISTANT_EDGE=1`. Verificar suscripción `ACTIVE` de tier `FREE`, bloqueo de acceso directo a Lambda, CORS, protección por IP y el límite atómico. Publicar el frontend con `ASSISTANT_PUBLIC=1` y poner el estado en `public` después de esas comprobaciones.
4. Para pausar, establecer `/portfolio/prod/assistant/status` en `paused`. Para volver a la beta, usar `beta`. El blog sigue sirviendo sus artículos.

## Control de costos

Mantener la distribución en CloudFront Free. A partir de USD 5 estimados la aplicación escribe `portfolio_assistant_budget_alert` en su grupo de logs de siete días. Su consulta es manual. Se retiran el filtro de métrica y la alarma asociados. La aplicación mantiene la reserva atómica de capacidad con límites de USD 8 estimados y 900 consultas mensuales. El modelo en uso es Amazon Nova Micro porque la cuenta no tiene acceso a Claude Haiku 5.5. Las cifras de referencia son USD 1.11 a 3.26 incrementales al mes para editor y asistente a ese volumen, antes de impuestos.
