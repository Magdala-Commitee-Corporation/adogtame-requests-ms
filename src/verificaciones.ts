/**
 * Módulo de verificación (adog_MS.md §5.4, flujos F2 y F3; solicitudes_verificacion.md).
 * Dos tipos con el mismo ciclo pendiente → resuelta: rescatista (ya tiene cuenta) y refugio (no la tiene).
 */
import {
  ApiError,
  type Identidad,
  DatosRefugioSchema,
  conflicto,
  correoSchema,
  dependenciaNoDisponible,
  noEncontrado,
  parsear,
  sinPermiso,
  telefonoSchema,
  textoSeguroSchema,
} from "@adogtame/shared";
import { z } from "zod";
import type { Dependencias } from "./deps.js";
import { MENSAJES, type EstadoVerificacion, enLotes, puedeSolicitarEn } from "./dominio.js";
import { type Item, type OperacionTx, TransaccionCancelada } from "./lib/almacen.js";
import { INDICES_DE_PENDIENTE, candadoRefugio, candadoRescatista, indicesVerificacion, verificacion } from "./lib/claves.js";
import { eventoEnTransaccion } from "./lib/outbox.js";

type Ctx = { requestId?: string };
export const VERSION_DATOS_REGISTRO = 1;

export interface DatosRegistro {
  version: number;
  nombreInstitucion: string;
  telefono: string;
  ubicacion: string;
  fechaCreacion?: string;
  paginaWeb?: string;
  descripcion?: string;
  /** Clave del almacenamiento (RNF-13), nunca una URL. */
  fotoPerfilUrl?: string;
}

export interface VerificacionItem extends Item {
  idSolicitud: string;
  tipo: "rescatista" | "refugio";
  estado: EstadoVerificacion;
  idUsuario?: string;
  correoSolicitante?: string;
  datosRegistro?: DatosRegistro;
  idAdminRevisor?: string;
  fechaSolicitud: string;
  fechaResolucion?: string;
}

// ---------- Formulario del refugio (RF-06, solicitudes_verificacion.md §2.3) ----------

/** Vacío o ausente equivale a no enviado (el formulario manda cadenas vacías). */
const opcional = <T extends z.ZodType>(esquema: T) =>
  z.preprocess((v) => (v === "" || v === null ? undefined : v), esquema.optional());

const urlHttp = z.url({ protocol: /^https?$/, error: "La página web debe ser una URL http o https." }).max(255);
const claveTemporal = z.string().regex(/^tmp\/[0-9a-f-]{36}\.(jpg|png|webp)$/, "La foto no es válida.");

/** Datos del formulario sin el correo. Se usa al crear y se vuelve a usar al aprobar (la base no valida el JSON). */
export const datosRegistroSchema = (ahora: Date) =>
  z.object({
    nombreInstitucion: textoSeguroSchema(120),
    telefono: telefonoSchema,
    ubicacion: textoSeguroSchema(255),
    fechaCreacion: opcional(
      z.iso.date().refine((f) => Date.parse(`${f}T00:00:00Z`) <= ahora.getTime(), "La fecha de creación no puede ser futura."),
    ),
    paginaWeb: opcional(urlHttp),
    descripcion: opcional(z.string().transform((v) => v.trim()).pipe(z.string().max(500))),
    fotoPerfilUrl: opcional(z.string().max(255)),
  });

const formularioRefugioSchema = (ahora: Date) =>
  datosRegistroSchema(ahora)
    .omit({ fotoPerfilUrl: true })
    .extend({ correo: correoSchema, fotoClave: opcional(claveTemporal) });

// ---------- Vistas ----------

const urlFoto = (dep: Dependencias, clave?: string) => (clave ? `${dep.webBase}/fotos/${clave}` : undefined);

const compactar = <T extends Record<string, unknown>>(o: T) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** Cola del administrador (SolicitudVerificacion de la web). */
const vistaAdmin = (dep: Dependencias, v: VerificacionItem, solicitante?: { nombre: string; correo: string; telefono: string }) =>
  v.tipo === "refugio"
    ? compactar({
        idSolicitud: v.idSolicitud,
        tipo: v.tipo,
        estado: v.estado,
        fechaSolicitud: v.fechaSolicitud,
        nombre: v.datosRegistro?.nombreInstitucion ?? "",
        correo: v.correoSolicitante ?? "",
        telefono: v.datosRegistro?.telefono,
        ubicacion: v.datosRegistro?.ubicacion,
        descripcion: v.datosRegistro?.descripcion,
        paginaWeb: v.datosRegistro?.paginaWeb,
        fechaCreacion: v.datosRegistro?.fechaCreacion,
        fotoUrl: urlFoto(dep, v.datosRegistro?.fotoPerfilUrl),
      })
    : compactar({
        idSolicitud: v.idSolicitud,
        tipo: v.tipo,
        estado: v.estado,
        fechaSolicitud: v.fechaSolicitud,
        idUsuario: v.idUsuario,
        nombre: solicitante?.nombre ?? "Usuario",
        correo: solicitante?.correo ?? "",
        telefono: solicitante?.telefono,
      });

const obtenerSolicitante = async (dep: Dependencias, idUsuario: string, ctx: Ctx) => {
  const { solicitantes } = await dep.auth.llamar("obtenerContactoSolicitante", { ids: [idUsuario] }, ctx);
  return solicitantes[0];
};

// ---------- Lecturas ----------

const leer = async (dep: Dependencias, id: string): Promise<VerificacionItem> => {
  const k = verificacion(id);
  const item = await dep.almacen.obtener(k.pk, k.sk, { consistente: true });
  if (!item) throw noEncontrado("La solicitud no existe.");
  return item as VerificacionItem;
};

/** RF-25: cola de pendientes, la más antigua primero. */
export const listarPendientes = async (dep: Dependencias, ctx: Ctx = {}) => {
  const items = (await dep.almacen.consultar({ indice: "ColaVerificacion", pk: "VSTATE#PENDIENTE", limite: 500 })) as VerificacionItem[];
  const ids = [...new Set(items.filter((i) => i.tipo === "rescatista" && i.idUsuario).map((i) => i.idUsuario!))];
  const personas = new Map<string, { nombre: string; correo: string; telefono: string }>();
  for (const lote of enLotes(ids)) {
    const r = await dep.auth.llamar("obtenerContactoSolicitante", { ids: lote }, ctx);
    for (const s of r.solicitantes) personas.set(s.idUsuario, s);
  }
  return items.map((i) => vistaAdmin(dep, i, i.idUsuario ? personas.get(i.idUsuario) : undefined));
};

/** Estado de la solicitud de rescatista propia (la web no tenía dónde leerlo) y cuándo puede reenviar. */
export const miVerificacion = async (dep: Dependencias, ident: Identidad) => {
  const [ultima] = (await dep.almacen.consultar({
    indice: "PorSolicitante",
    pk: `USER#${ident.idUsuario}`,
    skPrefijo: "VERIF#",
    descendente: true,
    limite: 1,
  })) as VerificacionItem[];
  if (!ultima) return { solicitud: null };
  return {
    solicitud: compactar({
      idSolicitud: ultima.idSolicitud,
      tipo: ultima.tipo,
      estado: ultima.estado,
      fechaSolicitud: ultima.fechaSolicitud,
      fechaResolucion: ultima.fechaResolucion,
      puedeSolicitarEn: ultima.estado === "rechazada" ? puedeSolicitarEn(ultima.fechaResolucion, dep.ahora()) : null,
    }),
  };
};

// ---------- Crear: rescatista (RF-24) ----------

export const solicitarRescatista = async (dep: Dependencias, ident: Identidad) => {
  if (ident.rol !== "MIEMBRO") throw sinPermiso("Solo los miembros pueden solicitar la verificación como rescatista.");
  const kc = candadoRescatista(ident.idUsuario);
  if (await dep.almacen.obtener(kc.pk, kc.sk, { consistente: true })) throw conflicto(MENSAJES.rescatistaPendiente);

  const [ultima] = (await dep.almacen.consultar({
    indice: "PorSolicitante",
    pk: `USER#${ident.idUsuario}`,
    skPrefijo: "VERIF#",
    descendente: true,
    limite: 1,
  })) as VerificacionItem[];
  // Aprobada pero el rol aún no cambia en la sesión (lo aplica Auth al procesar el evento): no se repite.
  if (ultima?.estado === "aprobada") throw conflicto("Tu solicitud de verificación ya fue aprobada.");
  if (ultima?.estado === "rechazada" && puedeSolicitarEn(ultima.fechaResolucion, dep.ahora())) throw conflicto(MENSAJES.rescatistaEspera);

  const idSolicitud = crypto.randomUUID();
  const fechaSolicitud = dep.ahora().toISOString();
  const item: VerificacionItem = {
    ...verificacion(idSolicitud),
    idSolicitud,
    tipo: "rescatista",
    estado: "pendiente",
    idUsuario: ident.idUsuario,
    fechaSolicitud,
    ...indicesVerificacion({ idSolicitud, idUsuario: ident.idUsuario, fechaSolicitud }, true),
  };
  try {
    await dep.almacen.transaccion([
      { tipo: "poner", item, condicion: { tipo: "noExiste" } },
      { tipo: "poner", item: { ...kc, idSolicitud }, condicion: { tipo: "noExiste" } },
    ]);
  } catch (error) {
    if (error instanceof TransaccionCancelada) throw conflicto(MENSAJES.rescatistaPendiente);
    throw error;
  }
  return { idSolicitud, estado: "pendiente" as const, fechaSolicitud, mensaje: "Tu solicitud fue enviada. Recibirás la respuesta en tu correo." };
};

// ---------- Crear: refugio (RF-06) ----------

const errorDeCorreo = (mensaje: string, codigo = "CONFLICTO") => new ApiError(409, codigo, mensaje, [{ campo: "correo", mensaje }]);

/** Foto temporal de un visitante (adaptador de almacenamiento). Devuelve la clave `tmp/...` para el formulario. */
export const subirFotoTemporal = async (dep: Dependencias, bytes: Uint8Array) => {
  if (!dep.almacenamiento) throw dependenciaNoDisponible();
  const { clave } = await dep.almacenamiento.subirTemporal(bytes);
  return { clave };
};

export const solicitarRefugio = async (dep: Dependencias, cuerpo: unknown, ctx: Ctx = {}) => {
  const { correo, fotoClave, ...formulario } = parsear(formularioRefugioSchema(dep.ahora()), cuerpo);
  if (fotoClave && !dep.almacenamiento) throw dependenciaNoDisponible();

  // RN-01: el correo no pertenece a ninguna cuenta (activa o eliminada) ni tiene otra solicitud pendiente.
  const { existe } = await dep.auth.llamar("existeCuentaConCorreo", { correo }, ctx);
  if (existe) throw errorDeCorreo(MENSAJES.correoRegistrado);
  const kc = candadoRefugio(correo);
  if (await dep.almacen.obtener(kc.pk, kc.sk, { consistente: true })) throw errorDeCorreo(MENSAJES.correoPendiente);

  const idSolicitud = crypto.randomUUID();
  // Si el almacenamiento falla no se registra la solicitud (RNF-11).
  const foto = fotoClave ? await dep.almacenamiento!.promover(fotoClave, `solicitudes-refugio/${idSolicitud}`) : undefined;
  const fechaSolicitud = dep.ahora().toISOString();
  const datosRegistro: DatosRegistro = compactar({ version: VERSION_DATOS_REGISTRO, ...formulario, fotoPerfilUrl: foto }) as never;
  const item: VerificacionItem = {
    ...verificacion(idSolicitud),
    idSolicitud,
    tipo: "refugio",
    estado: "pendiente",
    correoSolicitante: correo,
    datosRegistro,
    fechaSolicitud,
    ...indicesVerificacion({ idSolicitud, fechaSolicitud }, true),
  };
  try {
    await dep.almacen.transaccion([
      { tipo: "poner", item, condicion: { tipo: "noExiste" } },
      { tipo: "poner", item: { ...kc, idSolicitud }, condicion: { tipo: "noExiste" } },
    ]);
  } catch (error) {
    if (foto) await dep.almacenamiento!.eliminar(foto).catch(() => undefined);
    if (error instanceof TransaccionCancelada) throw errorDeCorreo(MENSAJES.correoPendiente);
    throw error;
  }
  return { idSolicitud, mensaje: "Tu solicitud fue enviada. En los próximos días recibirás la respuesta en tu correo." };
};

// ---------- Resolver (RF-25) ----------

/** Cierra la solicitud: estado, administrador, fecha; libera el candado y quita lo que ya no debe guardarse. */
const cerrar = (
  v: VerificacionItem,
  estado: Exclude<EstadoVerificacion, "pendiente">,
  admin: string | undefined,
  ahora: Date,
  extra: { poner?: Record<string, unknown> } = {},
): OperacionTx[] => [
  {
    tipo: "actualizar",
    ...verificacion(v.idSolicitud),
    poner: { estado, fechaResolucion: ahora.toISOString(), ...(admin ? { idAdminRevisor: admin } : {}), ...extra.poner },
    // Al resolver un refugio se anulan el correo y los datos (RNF-08, solicitudes_verificacion.md §3).
    quitar: [...INDICES_DE_PENDIENTE, ...(v.tipo === "refugio" ? ["correoSolicitante", "datosRegistro"] : [])],
    condicion: { tipo: "igual", atributo: "estado", valor: "pendiente" },
  },
  {
    tipo: "borrar",
    ...(v.tipo === "rescatista" ? candadoRescatista(v.idUsuario!) : candadoRefugio(v.correoSolicitante!)),
  },
];

const ejecutarResolucion = async (dep: Dependencias, ops: OperacionTx[]) => {
  try {
    await dep.almacen.transaccion(ops);
  } catch (error) {
    if (error instanceof TransaccionCancelada) throw conflicto(MENSAJES.verificacionResuelta);
    throw error;
  }
};

const leerPendiente = async (dep: Dependencias, id: string) => {
  const v = await leer(dep, id);
  if (v.estado !== "pendiente") throw conflicto(MENSAJES.verificacionResuelta);
  return v;
};

const correoDeResultado = (dep: Dependencias, plantilla: "verificacionAprobada" | "verificacionRechazada", para: string, nombre: string, tipo: string) =>
  eventoEnTransaccion(dep, "CorreoSolicitado", { plantilla, para, datos: { nombre, tipo } });

/** Rescatista: solo hace falta que la cuenta siga activa para avisarle por correo. */
const contactoVigente = async (dep: Dependencias, v: VerificacionItem, ctx: Ctx) => {
  const solicitante = await obtenerSolicitante(dep, v.idUsuario!, ctx);
  if (!solicitante || solicitante.eliminado) throw conflicto("La cuenta del solicitante ya no está disponible.");
  return solicitante;
};

export const aprobarVerificacion = async (dep: Dependencias, ident: Identidad, id: string, ctx: Ctx = {}) => {
  const v = await leerPendiente(dep, id);
  const ahora = dep.ahora();

  if (v.tipo === "rescatista") {
    // F3: una sola transacción con la aprobación y los eventos; Auth cambia el rol al procesar el evento.
    const s = await contactoVigente(dep, v, ctx);
    await ejecutarResolucion(dep, [
      ...cerrar(v, "aprobada", ident.idUsuario, ahora),
      eventoEnTransaccion(dep, "RescatistaAprobado", { idSolicitud: v.idSolicitud, idUsuario: v.idUsuario }),
      correoDeResultado(dep, "verificacionAprobada", s.correo, s.nombre, "rescatista"),
    ]);
    return;
  }

  // F2: se vuelven a validar los datos, se crea la cuenta (síncrono, con el id de la solicitud como clave de
  // idempotencia) y solo entonces se marca aprobada. Si falla la creación no queda nada; si falla la marca,
  // reintentar no duplica la cuenta. El correo con el enlace lo envía Auth al crear la cuenta.
  const datos = datosRegistroSchema(ahora).safeParse(v.datosRegistro);
  if (!datos.success || !v.correoSolicitante) throw conflicto("Los datos de la solicitud ya no son válidos y no se puede aprobar.");
  const refugio = DatosRefugioSchema.parse({ ...datos.data, fotoPerfilUrl: datos.data.fotoPerfilUrl ?? null });
  const cuenta = await dep.auth.llamar("crearCuentaRefugio", { idSolicitud: v.idSolicitud, correo: v.correoSolicitante, refugio }, ctx);
  await ejecutarResolucion(dep, cerrar(v, "aprobada", ident.idUsuario, ahora, { poner: { idUsuario: cuenta.idUsuario } }));
};

export const rechazarVerificacion = async (dep: Dependencias, ident: Identidad, id: string, ctx: Ctx = {}) => {
  const v = await leerPendiente(dep, id);
  const ahora = dep.ahora();
  let aviso: OperacionTx;
  if (v.tipo === "rescatista") {
    const s = await contactoVigente(dep, v, ctx);
    aviso = correoDeResultado(dep, "verificacionRechazada", s.correo, s.nombre, "rescatista");
  } else {
    aviso = correoDeResultado(dep, "verificacionRechazada", v.correoSolicitante!, v.datosRegistro?.nombreInstitucion ?? "", "refugio");
  }
  // Sin motivo (RN-37). El refugio puede reenviar de inmediato: el candado se libera aquí mismo.
  await ejecutarResolucion(dep, [...cerrar(v, "rechazada", ident.idUsuario, ahora), aviso]);
};

/** Baja de una cuenta (F6): su solicitud de rescatista pendiente pasa a rechazada, sin correo. */
export const rechazarVerificacionDeLaCuenta = async (dep: Dependencias, idUsuario: string): Promise<boolean> => {
  const kc = candadoRescatista(idUsuario);
  const candado = await dep.almacen.obtener(kc.pk, kc.sk, { consistente: true });
  if (!candado) return false;
  const v = (await dep.almacen.obtener(`VERIF#${candado.idSolicitud}`, "VERIF", { consistente: true })) as VerificacionItem | undefined;
  if (!v || v.estado !== "pendiente") return false;
  try {
    await dep.almacen.transaccion(cerrar(v, "rechazada", undefined, dep.ahora()));
    return true;
  } catch (error) {
    if (error instanceof TransaccionCancelada) return false;
    throw error;
  }
};
