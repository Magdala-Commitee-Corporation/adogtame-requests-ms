import { crearCorreoSes } from "@adogtame/shared/email";
import { crearPublicadorSns } from "@adogtame/shared/events";
import { crearClienteInterno } from "@adogtame/shared/internal";
import { crearAlmacenamientoS3 } from "@adogtame/shared/storage";
import type { Dependencias } from "../deps.js";
import { conErroresComoDependencia } from "../lib/clientes.js";
import { crearAlmacenDynamo } from "../lib/dynamo.js";

/**
 * Dependencias reales de las funciones Lambda. Un servicio que aún no está desplegado no tiene
 * `INTERNAL_FN_*`: la llamada falla con `DEPENDENCIA_NO_DISPONIBLE`, no al arrancar.
 */
export const dependenciasReales = (): Dependencias => {
  const topic = process.env.REQUESTS_EVENTS_TOPIC_ARN;
  const bucket = process.env.PHOTOS_BUCKET;
  const webBase = process.env.WEB_BASE_URL ?? "";
  return {
    almacen: crearAlmacenDynamo(process.env.REQUESTS_TABLE!),
    auth: conErroresComoDependencia(crearClienteInterno("auth", { llamante: "requests" })),
    dogs: conErroresComoDependencia(crearClienteInterno("dogs", { llamante: "requests" })),
    almacenamiento: bucket ? crearAlmacenamientoS3({ bucket, dominio: new URL(webBase).host }) : undefined,
    // Dev (EMAIL_LOG_LINKS=true): el adaptador registra los enlaces y no falla si SES (sandbox) rechaza al destinatario.
    correo: process.env.EMAIL_SENDER
      ? crearCorreoSes({ remitente: process.env.EMAIL_SENDER, registrarEnlaces: process.env.EMAIL_LOG_LINKS === "true" })
      : undefined,
    publicar: topic ? crearPublicadorSns(topic) : undefined,
    webBase,
    ahora: () => new Date(),
    stage: process.env.STAGE,
  };
};
