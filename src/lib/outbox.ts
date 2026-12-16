import type { TipoEvento } from "@adogtame/shared";
import { crearOutboxDynamo, elementoOutbox } from "@adogtame/shared/outbox-dynamo";
import type { Dependencias } from "../deps.js";
import type { Item, OperacionTx } from "./almacen.js";

const DIAS_OUTBOX = 7;

/**
 * Elemento del outbox para añadir a la transacción del cambio. Lleva `expiraEn` (TTL nativo) para que
 * un evento enviado, que puede contener un correo, no quede guardado para siempre.
 */
export const eventoEnTransaccion = (dep: Pick<Dependencias, "almacen" | "ahora">, tipo: TipoEvento, datos: Record<string, unknown>): OperacionTx => {
  const ahora = dep.ahora();
  const put = elementoOutbox(dep.almacen.tabla, tipo, datos, { fecha: ahora.toISOString() }).Put!;
  const item: Item = { ...(put.Item as Item), expiraEn: Math.floor(ahora.getTime() / 1000) + DIAS_OUTBOX * 86_400 };
  return { tipo: "poner", item, condicion: { tipo: "noExiste" } };
};

/**
 * Publica los pendientes (hasta 10, el más antiguo primero) después de responder. Si falla no afecta a
 * la petición: la siguiente petición los reintenta (no hay cron).
 */
export const publicarPendientes = async (dep: Pick<Dependencias, "almacen" | "publicar">) => {
  if (!dep.publicar) return;
  await crearOutboxDynamo(dep.almacen.outbox, dep.almacen.tabla, { servicio: "requests" })
    .publicarPendientes(dep.publicar)
    .catch((error) => console.error(JSON.stringify({ servicio: "requests", outbox: "falló el envío", error: String(error) })));
};
