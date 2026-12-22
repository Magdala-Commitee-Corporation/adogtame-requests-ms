# adogtame-requests-ms

Microservicio `Requests` de Adogtame. Función AWS Lambda en TypeScript detrás de su propia API HTTP de API Gateway, desplegada con SST v4.

Documentación del servicio: [`adog_MS.md`](https://github.com/Magdala-Commitee-Corporation/adogtame-docs/blob/main/agent/instruments/adog_MS.md).

## Ambientes

| Stage | API directa | Por CloudFront |
|---|---|---|
| `dev` | https://requests-api.dev.adogtame.vieerr.xyz | https://dev.adogtame.vieerr.xyz/api/requests |
| `prod` | https://requests-api.adogtame.vieerr.xyz | https://adogtame.vieerr.xyz/api/requests |

La API limita el tráfico a 50 peticiones por segundo con ráfagas de 100 y responde 429 al exceder (RNF-23).

## Endpoints

Las rutas son las de `adog_MS.md` §5.3 a §5.5 sin el prefijo `/requests` (el Router de CloudFront quita `/api/requests`). La identidad la entrega el autorizador de sesión de `Auth`; los errores siguen el contrato `{ codigo, mensaje, detalles? }`.

### Adopción

| Ruta | Quién | Respuesta |
|---|---|---|
| `POST /adoptions` `{ idPerro, confirmacion: true }` | Adoptante (MIEMBRO, RESCATISTA, ADMINISTRADOR; REFUGIO recibe 403) | 201 con la solicitud. 404 si el perro no existe, está eliminado o su publicador fue dado de baja; 409 si ya fue adoptado o ya hay una pendiente; 403 si es propio |
| `GET /adoptions/mine` | Con sesión | Arreglo, más reciente primero: `{ idSolicitud, estado, fechaSolicitud, mensaje, perro: { idPerro, nombre, fotoPrincipal, estado?, eliminado } }` (`eliminado: true` = mostrar el nombre sin enlace, RN-34) |
| `POST /adoptions/{id}/cancel` | El adoptante | 204; 409 «La solicitud ya no está pendiente y no puede cancelarse.» |
| `GET /adoptions/received` | Publicador | Lo mismo más `solicitante: { idUsuario, nombre, fotoUrl, telefono, correo, eliminado }` |
| `POST /adoptions/{id}/accept` | Publicador del perro | 204. Acepta, rechaza las demás pendientes del perro y guarda `AdopcionAceptada` en una transacción (F4) |
| `POST /adoptions/{id}/reject` | Publicador del perro | 204; 409 «La solicitud ya no está pendiente.» |

### Verificación

| Ruta | Quién | Qué hace |
|---|---|---|
| `POST /verifications/shelter` `{ nombreInstitucion, correo, telefono, ubicacion, fechaCreacion?, paginaWeb?, descripcion?, fotoClave? }` | Visitante | Valida el formulario (`solicitudes_verificacion.md` §2.3), que el correo no sea una cuenta (`Auth`) ni tenga otra pendiente, promueve la foto de `tmp/` y crea la solicitud pendiente. No crea cuenta. 201 `{ idSolicitud, mensaje }` |
| `POST /verifications/shelter/photo` (multipart, campo `foto`) | Visitante | Sube la foto opcional a `tmp/` (máx. 2 MB, JPEG, PNG o WebP) y devuelve `{ clave }` para `fotoClave`. Extensión local, ver abajo |
| `POST /verifications/rescuer` | Solo MIEMBRO | Crea la solicitud. 409 «Ya tienes una solicitud de verificación pendiente.» o «Podrás enviar una nueva solicitud en unos minutos.» (5 minutos desde el rechazo) |
| `GET /verifications/mine` | Con sesión | `{ solicitud: null }` o `{ solicitud: { idSolicitud, tipo, estado, fechaSolicitud, fechaResolucion?, puedeSolicitarEn } }`: estado de su última solicitud de rescatista. Extensión local |
| `GET /verifications` | ADMINISTRADOR | Pendientes, la más antigua primero: `{ idSolicitud, tipo, estado, fechaSolicitud, nombre, correo, telefono?, ubicacion?, descripcion?, paginaWeb?, fechaCreacion?, fotoUrl? }` (rescatista: nombre, correo y teléfono de `Auth`) |
| `POST /verifications/{id}/approve` | ADMINISTRADOR | Rescatista (F3): una transacción con la aprobación, `RescatistaAprobado` y `CorreoSolicitado`. Refugio (F2): vuelve a validar los datos, llama a `Auth.crearCuentaRefugio` (clave de idempotencia: el id de la solicitud), marca aprobada, vincula `idUsuario` y anula correo y datos. 204; 409 «La solicitud ya fue resuelta.» |
| `POST /verifications/{id}/reject` | ADMINISTRADOR | Rechaza sin motivo y avisa por correo (`CorreoSolicitado`); en refugio anula correo y datos y libera el correo para reenviar de inmediato. 204 |

Los avisos de resultado los envía este servicio: el evento `CorreoSolicitado` llega a su cola y el consumidor usa el adaptador de SES. En `dev` (`EMAIL_LOG_LINKS=true`) deja constancia en el registro y no falla si SES (sandbox) rechaza al destinatario. El correo de aprobación de un refugio, con el enlace para definir la contraseña, lo envía `Auth`.

### Eventos

Publica `AdopcionAceptada`, `RescatistaAprobado` y `CorreoSolicitado` (outbox en la misma transacción, envío tras cada petición). Consume `PerroAdoptado` y `PerroEliminado` (rechaza las pendientes del perro creadas antes del evento), `CuentaEliminada` (rechaza las adopciones pendientes como solicitante y como publicador y su solicitud de rescatista; no se reabren al restaurar) y `CorreoSolicitado`. Idempotencia por `idEvento` y orden por cuenta con elementos `EVENT#` y `ORDER#`.

### Extensiones locales (a mover a `@adogtame/shared` o a la especificación)

`GET /verifications/mine`, `POST /verifications/shelter/photo`, los campos `perro.eliminado` y `solicitante.eliminado` de las listas, `nombrePerro` guardado en la solicitud de adopción y el campo `fotoClave` del formulario de refugio.

### Operaciones internas (función `Internal`)

`rechazarPendientesDelPerro` (idempotente, sin aviso) y `existeSolicitudRefugioPendiente` (lectura fuertemente consistente del candado). Su nombre de función y su ARN están en SSM `/adogtame/<stage>/requests/internal-fn` y `internal-fn-arn`. La baja de una cuenta no es una operación interna: llega por el evento `CuentaEliminada`.

## Uso

```bash
npm install
npm test             # node:test con un almacén en memoria (sin AWS)
npm run typecheck
npm run dev          # sst dev en el stage dev
npm run deploy:dev
npm run deploy:prod
```

Requiere el perfil de AWS `bier-personal`.

## Diseño de datos (ADO-17, I0.4b)

Una sola tabla DynamoDB, `requests` (en `sst.config.ts` es el recurso `Requests`), con facturación por demanda y TTL en `expiraEn`. Claves `pk` / `sk` con prefijo de tipo. Todo lo que debe cumplirse a la vez (una solicitud y su candado, una resolución y el evento) se escribe con `TransactWriteItems` y condiciones. El código no usa DynamoDB directamente: pasa por la interfaz `Almacen` (`src/lib/almacen.ts`), con la implementación real (`src/lib/dynamo.ts`) y una en memoria para las pruebas (`test/almacen-memoria.ts`).

### Elementos

| Elemento | `pk` / `sk` | Atributos | Vive |
|---|---|---|---|
| Solicitud de adopción | `ADOPT#<id>` / `ADOPT` | `idSolicitud`, `idPerro`, `nombrePerro` (copia para el historial, RN-34), `idPublicador` (copia, §2.7), `idSolicitante` (idUsuario), `estado` (`pendiente`, `aceptada`, `rechazada`, `cancelada`), `mensaje` (RN-30, no se actualiza), `fechaSolicitud`, `fechaResolucion` | siempre |
| Candado de adopción | `PENDING#<idPerro>#<idSolicitante>` / `LOCK` | `idSolicitud` | solo mientras está pendiente |
| Solicitud de verificación | `VERIF#<id>` / `VERIF` | `tipo` (`rescatista`, `refugio`), `estado` (`pendiente`, `aprobada`, `rechazada`), `idUsuario` (rescatista siempre; refugio solo al aprobar), `correoSolicitante` y `datosRegistro` (solo refugio pendiente; se quitan al resolver), `idAdminRevisor`, `fechaSolicitud`, `fechaResolucion` | siempre |
| Candado de rescatista | `PENDING#RESCUER#<idUsuario>` / `LOCK` | `idSolicitud` | solo mientras está pendiente |
| Candado de refugio | `PENDING#SHELTER#<correo en minúsculas>` / `LOCK` | `idSolicitud` | solo mientras está pendiente |
| Evento del outbox | `OUTBOX#<idEvento>` / `EVENTO` | `tipo`, `fecha`, `datos`, `pendiente="1"` (se quita al enviar), `expiraEn` (7 días) | hasta que expira |
| Evento procesado | `EVENT#<idEvento>` / `DONE` | `expiraEn` (30 días) | idempotencia del consumidor |
| Orden por entidad | `ORDER#<clave>` / `DATE` | `fecha` | última fecha aplicada a la cuenta |

### Índices secundarios globales

Todos son eventualmente consistentes: **ninguna regla de unicidad depende de ellos** (esas usan los candados y lectura consistente).

| Índice | Clave (hash / range) | Quién aparece | Para qué |
|---|---|---|---|
| `PorSolicitante` | `gsi1pk=USER#<idUsuario>` / `gsi1sk=ADOPT#<fecha>#<id>` o `VERIF#<fecha>#<id>` | adopciones enviadas y verificaciones de rescatista (todas, para siempre) | historial del adoptante (RF-17), última solicitud del rescatista (espera de 5 minutos), estado propio |
| `PorPublicador` | `gsi2pk=PUB#<idPublicador>` / `gsi2sk=<fecha>#<id>` | adopciones recibidas (todas) | solicitudes recibidas (RF-22), baja de cuenta como publicador |
| `PendientesPorPerro` | `gsi3pk=DOG#<idPerro>` / `gsi3sk=<fecha>#<id>` | **solo adopciones pendientes** (se quitan al resolver) | aceptar (rechazar las demás), `rechazarPendientesDelPerro`, eventos del perro |
| `ColaVerificacion` | `gsi4pk=VSTATE#PENDIENTE` / `gsi4sk=<fecha>#<id>` | **solo verificaciones pendientes** | cola del administrador (RF-25) |
| `Pendientes` | `pendiente="1"` / `fecha` | **solo eventos sin enviar** | el outbox de `@adogtame/shared` |

Diferencias con la propuesta de `adog_MS.md` §5.2: el estado no va en la clave de `PorPublicador` (la lista recibida muestra todos los estados y la baja filtra las pendientes); en cambio `PendientesPorPerro` y `ColaVerificacion` son dispersos, con lo que "pendiente" se obtiene sin filtrar. El prefijo `ADOPT#`/`VERIF#` de `gsi1sk` separa las dos listas en `PorSolicitante`.

### Accesos

| Acceso | Operación DynamoDB | Consistencia |
|---|---|---|
| Solicitud por id (adopción o verificación) | `GetItem` `ADOPT#id` / `VERIF#id` | fuerte antes de resolver |
| Una pendiente por perro y adoptante | `TransactWriteItems`: `Put` solicitud + `Put` candado, ambos con `attribute_not_exists(pk)` | transaccional |
| Una pendiente de rescatista por usuario | ídem con `PENDING#RESCUER#usuario` | transaccional; la API lee antes el candado (fuerte) para dar el mensaje |
| Un correo pendiente de refugio | ídem con `PENDING#SHELTER#correo` (minúsculas); también responde `existeSolicitudRefugioPendiente` con `GetItem` | fuerte |
| Historial del adoptante | `Query` `PorSolicitante`, `gsi1pk=USER#id`, `begins_with(gsi1sk, "ADOPT#")`, descendente | eventual |
| Última verificación de un rescatista (espera 5 min, `GET /verifications/mine`) | `Query` `PorSolicitante`, `begins_with(gsi1sk, "VERIF#")`, descendente | eventual |
| Solicitudes recibidas | `Query` `PorPublicador`, `gsi2pk=PUB#id`, descendente | eventual |
| Pendientes de un perro | `Query` `PendientesPorPerro`, `gsi3pk=DOG#id` | eventual |
| Pendientes de una cuenta como publicador | `Query` `PorPublicador` con filtro `estado = pendiente` | eventual |
| Cola del administrador | `Query` `ColaVerificacion`, `gsi4pk=VSTATE#PENDIENTE` | eventual |
| Aceptar | una transacción: aceptar (condición `estado = pendiente`) + borrar su candado + rechazar las demás pendientes del perro (cada una con su condición y su candado borrado) + `Put` del evento `AdopcionAceptada` | transaccional |
| Resolver una verificación | una transacción: actualizar con condición `estado = pendiente` + borrar candado(s) + eventos | transaccional |
| Publicar eventos | `Query` `Pendientes` + `UpdateItem` que quita `pendiente` | eventual |

Una transacción admite 100 operaciones: al aceptar caben unas 48 solicitudes más del mismo perro; si hubiera más, las restantes se rechazan después en lotes y `PerroAdoptado` (que `Dogs` publica al marcar el perro) vuelve a barrer lo que quede. Una solicitud que el índice aún no veía al aceptar se rechaza también con ese evento (flujo F4, intervalo).

### Datos que no se guardan

La edad, el nombre y el contacto de los usuarios, los datos de los perros (salvo `nombrePerro`) y la espera tras un rechazo (se calcula con `fechaResolucion`). Al resolver una solicitud de refugio se quitan `correoSolicitante` y `datosRegistro`; el correo del aviso viaja en el evento `CorreoSolicitado`, que expira del outbox a los 7 días.

### Prueba de humo contra DynamoDB real

```bash
REQUESTS_TABLE=<tabla de dev> npm run smoke    # AWS_PROFILE=bier-personal
```

Comprueba transacciones con condiciones, candados, lectura consistente, índices dispersos y el outbox. Escribe y borra solo elementos con ids aleatorios.

## Eventos

La función `Events` está suscrita **directamente** a los temas SNS de `adogtame-infra`, con filtro por tipo de evento (`suscribirFuncionASns` de `@adogtame/shared/sst`): sin colas intermedias, sin sondeo y sin costo en reposo. Lambda reintenta la invocación 2 veces y, agotados los intentos, deja el evento en la cola de fallos `EventsDlq` (sin consumidor). El consumidor (`src/handlers/events.ts`) tiene un límite de 60 s. Detalle de los eventos en `adog_MS.md` §7.

## Pruebas en local

```bash
npm run lint
npm test                  # unitarias, sin Docker
npm run test:coverage     # unitarias con cobertura mínima
docker compose up -d      # DynamoDB Local
npm run test:integration  # usa .env.integration.testing
docker compose down
```

## CI/CD y pruebas

- **Pruebas:** convenciones en [`TESTING.md`](https://github.com/Magdala-Commitee-Corporation/adogtame-shared/blob/dev/TESTING.md). `npm run lint`, `npm run typecheck` y `npm test` deben pasar.
- **CI** (`.github/workflows/ci.yml`): en cada *pull request* a `dev`, `testing` o `main`, y en cada *push* a `testing`, corre con Node 24 lint (Biome), typecheck, pruebas unitarias y de integración (DynamoDB Local). En los PR a `testing` o `main` y en los *push* a `testing` exige además cobertura mínima (90 % de líneas y ramas, 85 % de funciones) y `npm audit` sin vulnerabilidades altas en las dependencias de producción. El check `CI` resume el resultado. No accede a AWS.
- **Despliegue a `dev`:** al unir a `dev`, `.github/workflows/cd.yml` valida con el CI y luego ejecuta `npx sst deploy --stage dev` con el rol de GitHub OIDC `adogtame-github-deploy-dev` (variable de repositorio `AWS_DEPLOY_ROLE_ARN`). Hay un solo despliegue a la vez por repositorio (`concurrency`).
- **Producción:** el trabajo `deploy-prod` (rama `main`) está **desactivado**: solo corre si la variable `DEPLOY_PROD` vale `true` y existe `AWS_DEPLOY_ROLE_ARN_PROD`.

