/** Reglas puras de `Requests` (sin acceso a datos ni a otros servicios). */

export type EstadoAdopcion = "pendiente" | "aceptada" | "rechazada" | "cancelada";
export type EstadoVerificacion = "pendiente" | "aprobada" | "rechazada";

/** Espera del rescatista tras un rechazo (RN-36): 5 minutos desde `fechaResolucion`. */
export const ESPERA_RESCATISTA_MS = 5 * 60_000;

export const MENSAJES = {
  adopcionNoPendiente: "La solicitud ya no está pendiente.",
  adopcionNoCancelable: "La solicitud ya no está pendiente y no puede cancelarse.",
  adopcionDuplicada: "Ya tienes una solicitud pendiente para este perro.",
  perroAdoptado: "Este perro ya fue adoptado.",
  perroPropio: "No puedes solicitar la adopción de un perro propio.",
  refugioNoAdopta: "Los refugios no pueden solicitar adopciones.",
  verificacionResuelta: "La solicitud ya fue resuelta.",
  rescatistaPendiente: "Ya tienes una solicitud de verificación pendiente.",
  rescatistaEspera: "Podrás enviar una nueva solicitud en unos minutos.",
  correoRegistrado: "El correo ya está registrado.",
  correoPendiente: "Ya existe una solicitud pendiente con este correo.",
} as const;

/** Mensaje automático de la solicitud (RN-30): nombre, perro, teléfono vigente y enlace al perfil. */
export const mensajeDeAdopcion = (d: { nombre: string; telefono: string; nombrePerro: string; enlacePerfil: string }) =>
  `Hola, soy ${d.nombre} y quiero adoptar a ${d.nombrePerro}. Mi teléfono es ${d.telefono}. Puedes ver mi perfil en ${d.enlacePerfil}.`;

/** Momento desde el que un rescatista rechazado puede volver a solicitar, o `null` si ya puede. */
export const puedeSolicitarEn = (fechaResolucion: string | undefined, ahora: Date): string | null => {
  if (!fechaResolucion) return null;
  const hasta = Date.parse(fechaResolucion) + ESPERA_RESCATISTA_MS;
  return hasta > ahora.getTime() ? new Date(hasta).toISOString() : null;
};

/** Divide una lista en lotes (las llamadas internas admiten hasta 100 ids). */
export const enLotes = <T>(lista: readonly T[], tamano = 100): T[][] => {
  const lotes: T[][] = [];
  for (let i = 0; i < lista.length; i += tamano) lotes.push(lista.slice(i, i + tamano));
  return lotes;
};
