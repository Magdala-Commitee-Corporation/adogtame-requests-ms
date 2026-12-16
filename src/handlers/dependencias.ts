import { crearPublicadorSns } from "@adogtame/shared/events";
import { crearClienteInterno } from "@adogtame/shared/internal";
import { crearAlmacenamientoS3 } from "@adogtame/shared/storage";
import type { Dependencias } from "../deps.js";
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
    auth: crearClienteInterno("auth", { llamante: "requests" }),
    dogs: crearClienteInterno("dogs", { llamante: "requests" }),
    almacenamiento: bucket ? crearAlmacenamientoS3({ bucket, dominio: new URL(webBase).host }) : undefined,
    publicar: topic ? crearPublicadorSns(topic) : undefined,
    webBase,
    ahora: () => new Date(),
    stage: process.env.STAGE,
  };
};
