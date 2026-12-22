/**
 * Claves de la tabla `requests` (adog_MS.md §5.2). Una sola tabla con prefijo de tipo en cada clave.
 * Ver el README para la tabla de accesos.
 */

export const INDICES = {
  /** Historial de un usuario: adopciones que envió y solicitudes de verificación propias. */
  PorSolicitante: { pk: "gsi1pk", sk: "gsi1sk" },
  /** Adopciones recibidas por un publicador (todas las del historial). */
  PorPublicador: { pk: "gsi2pk", sk: "gsi2sk" },
  /** Solo adopciones pendientes: las de un perro. Se vacía al resolver. */
  PendientesPorPerro: { pk: "gsi3pk", sk: "gsi3sk" },
  /** Solo verificaciones pendientes: la cola del administrador. Se vacía al resolver. */
  ColaVerificacion: { pk: "gsi4pk", sk: "gsi4sk" },
  /** Outbox: solo eventos sin enviar (los crea `@adogtame/shared/outbox-dynamo`). */
  Pendientes: { pk: "pendiente", sk: "fecha" },
} as const;
export type NombreIndice = keyof typeof INDICES;

export const adopcion = (id: string) => ({ pk: `ADOPT#${id}`, sk: "ADOPT" });
export const candadoAdopcion = (idPerro: string, idSolicitante: string) => ({
  pk: `PENDING#${idPerro}#${idSolicitante}`,
  sk: "LOCK",
});
export const verificacion = (id: string) => ({ pk: `VERIF#${id}`, sk: "VERIF" });
export const candadoRescatista = (idUsuario: string) => ({ pk: `PENDING#RESCUER#${idUsuario}`, sk: "LOCK" });
export const normalizarCorreo = (correo: string) => correo.trim().toLowerCase();
export const candadoRefugio = (correo: string) => ({ pk: `PENDING#SHELTER#${normalizarCorreo(correo)}`, sk: "LOCK" });
/** Eventos ya procesados (idempotencia del consumidor). */
export const eventoProcesado = (idEvento: string) => ({ pk: `EVENT#${idEvento}`, sk: "DONE" });
/** Última fecha aplicada por entidad (orden del consumidor). */
export const ordenDeEntidad = (clave: string) => ({ pk: `ORDER#${clave}`, sk: "DATE" });

/** Atributos de índice de una adopción pendiente o resuelta. */
export const indicesAdopcion = (a: { idSolicitud: string; idSolicitante: string; idPublicador: string; idPerro: string; fechaSolicitud: string }, pendiente: boolean) => ({
  gsi1pk: `USER#${a.idSolicitante}`,
  gsi1sk: `ADOPT#${a.fechaSolicitud}#${a.idSolicitud}`,
  gsi2pk: `PUB#${a.idPublicador}`,
  gsi2sk: `${a.fechaSolicitud}#${a.idSolicitud}`,
  ...(pendiente ? { gsi3pk: `DOG#${a.idPerro}`, gsi3sk: `${a.fechaSolicitud}#${a.idSolicitud}` } : {}),
});
/** Atributos de índice de una verificación. Los de rescatista llevan usuario; los de refugio, no. */
export const indicesVerificacion = (v: { idSolicitud: string; idUsuario?: string | null; fechaSolicitud: string }, pendiente: boolean) => ({
  ...(v.idUsuario ? { gsi1pk: `USER#${v.idUsuario}`, gsi1sk: `VERIF#${v.fechaSolicitud}#${v.idSolicitud}` } : {}),
  ...(pendiente ? { gsi4pk: "VSTATE#PENDIENTE", gsi4sk: `${v.fechaSolicitud}#${v.idSolicitud}` } : {}),
});

/** Atributos de índice que se quitan al resolver. */
export const INDICES_DE_PENDIENTE = ["gsi3pk", "gsi3sk", "gsi4pk", "gsi4sk"] as const;
