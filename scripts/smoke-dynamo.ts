/**
 * Prueba de humo contra la tabla real de `dev`: transacciones con condiciones, candados con lectura
 * consistente, índices dispersos y el outbox. Uso: REQUESTS_TABLE=<tabla> npm run smoke
 * Escribe y borra solo elementos con un prefijo aleatorio.
 */
import { crearOutboxDynamo, elementoOutbox } from "@adogtame/shared/outbox-dynamo";
import { TransaccionCancelada } from "../src/lib/almacen.js";
import { crearAlmacenDynamo } from "../src/lib/dynamo.js";
import { adopcion, candadoAdopcion, indicesAdopcion } from "../src/lib/claves.js";

const tabla = process.env.REQUESTS_TABLE;
if (!tabla) throw new Error("Falta REQUESTS_TABLE");
const almacen = crearAlmacenDynamo(tabla);
const comprobar = (cond: boolean, msg: string) => {
  if (!cond) throw new Error(`FALLO: ${msg}`);
  console.log(`ok  ${msg}`);
};

const idSolicitud = crypto.randomUUID();
const idPerro = crypto.randomUUID();
const idSolicitante = crypto.randomUUID();
const idPublicador = crypto.randomUUID();
const fechaSolicitud = new Date().toISOString();
const base = { idSolicitud, idPerro, idSolicitante, idPublicador, fechaSolicitud };
const item = { ...adopcion(idSolicitud), ...base, estado: "pendiente", ...indicesAdopcion(base, true) };
const candado = { ...candadoAdopcion(idPerro, idSolicitante), idSolicitud };
const creacion = [
  { tipo: "poner" as const, item, condicion: { tipo: "noExiste" as const } },
  { tipo: "poner" as const, item: candado, condicion: { tipo: "noExiste" as const } },
];

await almacen.transaccion(creacion);
comprobar(true, "crea la solicitud y el candado en una transacción");

const repetida = await almacen
  .transaccion([{ tipo: "poner", item: { ...item, pk: `ADOPT#${crypto.randomUUID()}` }, condicion: { tipo: "noExiste" } }, creacion[1]])
  .then(() => undefined, (e) => e);
comprobar(repetida instanceof TransaccionCancelada && repetida.indice === 1, "el segundo candado igual falla y señala la operación 1");

const consistente = await almacen.obtener(candado.pk, candado.sk, { consistente: true });
comprobar(consistente?.idSolicitud === idSolicitud, "lectura consistente del candado");

// Los índices son eventualmente consistentes: se reintenta unos segundos.
const esperar = async <T>(f: () => Promise<T | undefined | false>) => {
  for (let i = 0; i < 20; i++) {
    const r = await f();
    if (r) return r;
    await new Promise((res) => setTimeout(res, 500));
  }
  return undefined;
};
comprobar(!!(await esperar(async () => (await almacen.consultar({ indice: "PorSolicitante", pk: `USER#${idSolicitante}`, skPrefijo: "ADOPT#" })).length === 1)), "GSI PorSolicitante");
comprobar(!!(await esperar(async () => (await almacen.consultar({ indice: "PorPublicador", pk: `PUB#${idPublicador}` })).length === 1)), "GSI PorPublicador");
comprobar(!!(await esperar(async () => (await almacen.consultar({ indice: "PendientesPorPerro", pk: `DOG#${idPerro}` })).length === 1)), "GSI PendientesPorPerro");

await almacen.transaccion([
  { tipo: "actualizar", ...adopcion(idSolicitud), poner: { estado: "aceptada" }, quitar: ["gsi3pk", "gsi3sk"], condicion: { tipo: "igual", atributo: "estado", valor: "pendiente" } },
  { tipo: "borrar", pk: candado.pk, sk: candado.sk },
]);
const fallo = await almacen
  .transaccion([{ tipo: "actualizar", ...adopcion(idSolicitud), poner: { estado: "rechazada" }, condicion: { tipo: "igual", atributo: "estado", valor: "pendiente" } }])
  .then(() => undefined, (e) => e);
comprobar(fallo instanceof TransaccionCancelada, "resolver dos veces falla por la condición de estado");
comprobar(!!(await esperar(async () => (await almacen.consultar({ indice: "PendientesPorPerro", pk: `DOG#${idPerro}` })).length === 0)), "el índice disperso se vacía al resolver");

// Outbox: el elemento sale en la transacción y el índice Pendientes lo ve hasta que se publica.
const evento = elementoOutbox(tabla, "AdopcionAceptada", { idSolicitud, idPerro }).Put!.Item as { pk: string; sk: string; idEvento: string };
await almacen.transaccion([{ tipo: "poner", item: evento as never, condicion: { tipo: "noExiste" } }]);
const publicados: string[] = [];
const outbox = crearOutboxDynamo(almacen.outbox, tabla, { servicio: "requests-smoke" });
await esperar(async () => {
  await outbox.publicarPendientes(async (e) => {
      // Solo consume el evento de la prueba: otro pendiente real debe publicarlo la API, no esta prueba.
      if (e.idEvento !== evento.idEvento) throw new Error("hay otro evento pendiente");
      publicados.push(e.idEvento);
    });
  return publicados.includes(evento.idEvento);
});
comprobar(publicados.includes(evento.idEvento), "el outbox publica por el índice Pendientes");

for (const k of [adopcion(idSolicitud), candado, { pk: evento.pk, sk: evento.sk }]) await almacen.transaccion([{ tipo: "borrar", pk: k.pk, sk: k.sk }]);
console.log("Prueba de humo terminada.");
