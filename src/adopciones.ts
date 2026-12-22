/**
 * Módulo de adopción (adog_MS.md §5.3, flujos F4 y F7). Funciones de aplicación: autorizan, llaman a
 * `Auth` y `Dogs` y controlan la transacción en DynamoDB. Las reglas puras están en `dominio.ts`.
 */
import { type Identidad, type PerroResumen, conflicto, noAutenticado, noEncontrado, sinPermiso } from "@adogtame/shared";
import type { Dependencias } from "./deps.js";
import { MENSAJES, enLotes, mensajeDeAdopcion } from "./dominio.js";
import { type Item, type OperacionTx, TransaccionCancelada } from "./lib/almacen.js";
import { INDICES_DE_PENDIENTE, adopcion, candadoAdopcion, indicesAdopcion } from "./lib/claves.js";
import { eventoEnTransaccion } from "./lib/outbox.js";
import type { EstadoAdopcion } from "./dominio.js";

export interface AdopcionItem extends Item {
  idSolicitud: string;
  idPerro: string;
  nombrePerro: string;
  idPublicador: string;
  idSolicitante: string;
  estado: EstadoAdopcion;
  mensaje: string;
  fechaSolicitud: string;
  fechaResolucion?: string;
}

const LIMITE_LISTA = 200;
/** Una transacción admite 100 operaciones; aceptar usa 3 y cada rechazo adicional 2. */
const MAX_RECHAZOS_EN_ACEPTAR = 48;

type Ctx = { requestId?: string };

// ---------- Vistas ----------

const vistaPerro = (item: AdopcionItem, perro: PerroResumen | undefined) => ({
  idPerro: item.idPerro,
  nombre: perro?.nombre ?? item.nombrePerro,
  fotoPrincipal: perro?.fotoPrincipal ?? null,
  ...(perro ? { estado: perro.estado } : {}),
  // RN-34: un perro eliminado, o de un publicador eliminado, se muestra sin enlace a su perfil.
  eliminado: !perro || perro.publicadorEliminado,
});

const vistaSolicitud = (item: AdopcionItem, perro: PerroResumen | undefined) => ({
  idSolicitud: item.idSolicitud,
  estado: item.estado,
  fechaSolicitud: item.fechaSolicitud,
  mensaje: item.mensaje,
  perro: vistaPerro(item, perro),
});

const perrosPorId = async (dep: Dependencias, ids: string[], ctx: Ctx) => {
  const mapa = new Map<string, PerroResumen>();
  for (const lote of enLotes([...new Set(ids)])) {
    const { perros } = await dep.dogs.llamar("consultarPerros", { ids: lote }, ctx);
    for (const p of perros) mapa.set(p.idPerro, p);
  }
  return mapa;
};

// ---------- Lecturas ----------

const leer = async (dep: Dependencias, id: string, consistente = true): Promise<AdopcionItem> => {
  const k = adopcion(id);
  const item = await dep.almacen.obtener(k.pk, k.sk, { consistente });
  if (!item) throw noEncontrado("La solicitud no existe.");
  return item as AdopcionItem;
};

/** RF-17: historial del adoptante, más reciente primero. */
export const listarMias = async (dep: Dependencias, ident: Identidad, ctx: Ctx = {}) => {
  const items = (await dep.almacen.consultar({
    indice: "PorSolicitante",
    pk: `USER#${ident.idUsuario}`,
    skPrefijo: "ADOPT#",
    descendente: true,
    limite: LIMITE_LISTA,
  })) as AdopcionItem[];
  if (!items.length) return [];
  const perros = await perrosPorId(dep, items.map((i) => i.idPerro), ctx);
  return items.map((i) => vistaSolicitud(i, perros.get(i.idPerro)));
};

/** RF-22: solicitudes de los perros del publicador, con los datos del interesado (lote a `Auth` y a `Dogs`). */
export const listarRecibidas = async (dep: Dependencias, ident: Identidad, ctx: Ctx = {}) => {
  const items = (await dep.almacen.consultar({
    indice: "PorPublicador",
    pk: `PUB#${ident.idUsuario}`,
    descendente: true,
    limite: LIMITE_LISTA,
  })) as AdopcionItem[];
  if (!items.length) return [];
  const perros = await perrosPorId(dep, items.map((i) => i.idPerro), ctx);
  const solicitantes = new Map<string, { idUsuario: string; nombre: string; fotoPerfilUrl: string | null; telefono: string; correo: string; eliminado: boolean }>();
  for (const lote of enLotes([...new Set(items.map((i) => i.idSolicitante))])) {
    const r = await dep.auth.llamar("obtenerContactoSolicitante", { ids: lote }, ctx);
    for (const s of r.solicitantes) solicitantes.set(s.idUsuario, s);
  }
  return items.map((i) => {
    const s = solicitantes.get(i.idSolicitante);
    return {
      ...vistaSolicitud(i, perros.get(i.idPerro)),
      solicitante: {
        idUsuario: i.idSolicitante,
        nombre: s?.nombre ?? "Usuario",
        fotoUrl: s?.fotoPerfilUrl ?? null,
        telefono: s?.telefono ?? "",
        correo: s?.correo ?? "",
        eliminado: s?.eliminado ?? true,
      },
    };
  });
};

// ---------- Crear (RF-16, F7) ----------

export const solicitarAdopcion = async (dep: Dependencias, ident: Identidad, idPerro: string, ctx: Ctx = {}) => {
  if (ident.rol === "REFUGIO") throw sinPermiso(MENSAJES.refugioNoAdopta);
  const { perros } = await dep.dogs.llamar("consultarPerros", { ids: [idPerro] }, ctx);
  const perro = perros[0];
  // Un perro eliminado, o de un publicador dado de baja, no existe para el solicitante (RNF-07).
  if (!perro || perro.publicadorEliminado) throw noEncontrado("El perro no existe.");
  if (perro.estado === "adoptado") throw conflicto(MENSAJES.perroAdoptado);
  if (perro.idPublicador === ident.idUsuario) throw sinPermiso(MENSAJES.perroPropio);

  const { solicitantes } = await dep.auth.llamar("obtenerContactoSolicitante", { ids: [ident.idUsuario] }, ctx);
  const yo = solicitantes[0];
  if (!yo || yo.eliminado) throw noAutenticado("Tu cuenta ya no está disponible.");

  const idSolicitud = crypto.randomUUID();
  const fechaSolicitud = dep.ahora().toISOString();
  const base = { idSolicitud, idPerro, idPublicador: perro.idPublicador, idSolicitante: ident.idUsuario, fechaSolicitud };
  const item: AdopcionItem = {
    ...adopcion(idSolicitud),
    ...base,
    nombrePerro: perro.nombre,
    estado: "pendiente",
    mensaje: mensajeDeAdopcion({
      nombre: yo.nombre,
      telefono: yo.telefono,
      nombrePerro: perro.nombre,
      enlacePerfil: `${dep.webBase}/usuarios/${ident.idUsuario}`,
    }),
    ...indicesAdopcion(base, true),
  };
  try {
    await dep.almacen.transaccion([
      { tipo: "poner", item, condicion: { tipo: "noExiste" } },
      { tipo: "poner", item: { ...candadoAdopcion(idPerro, ident.idUsuario), idSolicitud }, condicion: { tipo: "noExiste" } },
    ]);
  } catch (error) {
    if (error instanceof TransaccionCancelada) throw conflicto(MENSAJES.adopcionDuplicada);
    throw error;
  }
  return vistaSolicitud(item, perro);
};

// ---------- Resolver ----------

/** Operaciones que pasan una solicitud pendiente a su estado final y liberan su candado. */
const resolver = (item: AdopcionItem, estado: Exclude<EstadoAdopcion, "pendiente">, ahora: Date): OperacionTx[] => [
  {
    tipo: "actualizar",
    ...adopcion(item.idSolicitud),
    poner: { estado, fechaResolucion: ahora.toISOString() },
    quitar: INDICES_DE_PENDIENTE,
    condicion: { tipo: "igual", atributo: "estado", valor: "pendiente" },
  },
  { tipo: "borrar", ...candadoAdopcion(item.idPerro, item.idSolicitante) },
];

const resolverUna = async (dep: Dependencias, item: AdopcionItem, estado: "cancelada" | "rechazada", mensajeConflicto: string) => {
  try {
    await dep.almacen.transaccion(resolver(item, estado, dep.ahora()));
  } catch (error) {
    if (error instanceof TransaccionCancelada) throw conflicto(mensajeConflicto);
    throw error;
  }
};

/** RF-18: solo el adoptante que la envió, y solo si sigue pendiente. */
export const cancelarAdopcion = async (dep: Dependencias, ident: Identidad, id: string) => {
  const item = await leer(dep, id);
  if (item.idSolicitante !== ident.idUsuario) throw sinPermiso();
  if (item.estado !== "pendiente") throw conflicto(MENSAJES.adopcionNoCancelable);
  await resolverUna(dep, item, "cancelada", MENSAJES.adopcionNoCancelable);
};

const leerParaPublicador = async (dep: Dependencias, ident: Identidad, id: string) => {
  const item = await leer(dep, id);
  // Solo el publicador del perro (copia guardada en la solicitud); el administrador no resuelve las ajenas.
  if (item.idPublicador !== ident.idUsuario) throw sinPermiso();
  if (item.estado !== "pendiente") throw conflicto(MENSAJES.adopcionNoPendiente);
  return item;
};

/** RF-22: rechazar cambia solo esa solicitud. */
export const rechazarAdopcion = async (dep: Dependencias, ident: Identidad, id: string) => {
  const item = await leerParaPublicador(dep, ident, id);
  await resolverUna(dep, item, "rechazada", MENSAJES.adopcionNoPendiente);
};

/**
 * Flujo F4: en una sola transacción acepta la solicitud, rechaza las demás pendientes del perro y
 * guarda `AdopcionAceptada`. Las que el índice aún no veía las rechaza `PerroAdoptado` después.
 */
export const aceptarAdopcion = async (dep: Dependencias, ident: Identidad, id: string) => {
  for (let intento = 0; intento < 3; intento++) {
    const item = await leerParaPublicador(dep, ident, id);
    const candidatas = (await dep.almacen.consultar({ indice: "PendientesPorPerro", pk: `DOG#${item.idPerro}` })) as AdopcionItem[];
    const otras: AdopcionItem[] = [];
    for (const c of candidatas) {
      if (c.idSolicitud === id) continue;
      // El índice es eventualmente consistente: se confirma cada una con lectura fuerte.
      const actual = await leer(dep, c.idSolicitud).catch(() => undefined);
      if (actual?.estado === "pendiente") otras.push(actual);
    }
    const ahora = dep.ahora();
    const aRechazar = otras.slice(0, MAX_RECHAZOS_EN_ACEPTAR);
    try {
      await dep.almacen.transaccion([
        ...resolver(item, "aceptada", ahora),
        ...aRechazar.flatMap((o) => resolver(o, "rechazada", ahora)),
        eventoEnTransaccion(dep, "AdopcionAceptada", { idSolicitud: id, idPerro: item.idPerro }),
      ]);
    } catch (error) {
      if (!(error instanceof TransaccionCancelada)) throw error;
      continue; // otra petición cambió una de las solicitudes: se vuelve a leer
    }
    // Si había más de las que caben en la transacción, el resto se rechaza aparte.
    if (otras.length > aRechazar.length) await rechazarPendientesDelPerro(dep, item.idPerro);
    return;
  }
  throw conflicto(MENSAJES.adopcionNoPendiente);
};

// ---------- Rechazos del sistema (eventos y operaciones internas) ----------

/** Rechaza una solicitud pendiente sin intervención de nadie. `false` si otra petición ya la había resuelto. */
export const rechazarPorSistema = async (dep: Dependencias, item: AdopcionItem): Promise<boolean> => {
  try {
    await dep.almacen.transaccion(resolver(item, "rechazada", dep.ahora()));
    return true;
  } catch (error) {
    if (error instanceof TransaccionCancelada) return false;
    throw error;
  }
};

/**
 * Rechaza las pendientes de un perro (idempotente, sin aviso). `antesDe`: solo las creadas antes de esa
 * fecha (un evento de `Dogs` no debe rechazar solicitudes de un perro que volvió a estar disponible).
 */
export const rechazarPendientesDelPerro = async (dep: Dependencias, idPerro: string, antesDe?: string): Promise<number> => {
  const candidatas = (await dep.almacen.consultar({ indice: "PendientesPorPerro", pk: `DOG#${idPerro}` })) as AdopcionItem[];
  let rechazadas = 0;
  for (const c of candidatas) {
    if (antesDe && Date.parse(c.fechaSolicitud) > Date.parse(antesDe)) continue;
    if (await rechazarPorSistema(dep, c)) rechazadas++;
  }
  return rechazadas;
};

/** Baja de una cuenta (F6): rechaza las pendientes que envió y las que recibió como publicador. */
export const rechazarPendientesDeLaCuenta = async (dep: Dependencias, idUsuario: string): Promise<number> => {
  const enviadas = (await dep.almacen.consultar({ indice: "PorSolicitante", pk: `USER#${idUsuario}`, skPrefijo: "ADOPT#" })) as AdopcionItem[];
  const recibidas = (await dep.almacen.consultar({ indice: "PorPublicador", pk: `PUB#${idUsuario}` })) as AdopcionItem[];
  const vistas = new Set<string>();
  let rechazadas = 0;
  for (const i of [...enviadas, ...recibidas]) {
    if (i.estado !== "pendiente" || vistas.has(i.idSolicitud)) continue;
    vistas.add(i.idSolicitud);
    if (await rechazarPorSistema(dep, i)) rechazadas++;
  }
  return rechazadas;
};
