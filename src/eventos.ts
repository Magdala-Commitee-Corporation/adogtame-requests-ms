/**
 * Consumidor de eventos de Requests (adog_MS.md §5.6, §7). Idempotente por `idEvento` y atento al
 * orden: un evento más antiguo que el último aplicado a la misma cuenta se ignora.
 */
import { crearConsumidorSqs, type Idempotencia, type OrdenPorFecha } from "@adogtame/shared/events";
import { rechazarPendientesDeLaCuenta, rechazarPendientesDelPerro } from "./adopciones.js";
import type { Dependencias } from "./deps.js";
import { eventoProcesado, ordenDeEntidad } from "./lib/claves.js";

const DIAS_EVENTO_PROCESADO = 30;

export const idempotenciaDynamo = (dep: Dependencias): Idempotencia => ({
  yaProcesado: async (idEvento) => {
    const k = eventoProcesado(idEvento);
    return (await dep.almacen.obtener(k.pk, k.sk, { consistente: true })) !== undefined;
  },
  marcarProcesado: async (idEvento) => {
    await dep.almacen.poner({
      ...eventoProcesado(idEvento),
      expiraEn: Math.floor(dep.ahora().getTime() / 1000) + DIAS_EVENTO_PROCESADO * 86_400,
    });
  },
});

export const ordenDynamo = (dep: Dependencias): OrdenPorFecha => ({
  ultimaFecha: async (clave) => {
    const k = ordenDeEntidad(clave);
    return (await dep.almacen.obtener(k.pk, k.sk, { consistente: true }))?.fecha as string | undefined;
  },
  guardarFecha: async (clave, fecha) => {
    await dep.almacen.poner({ ...ordenDeEntidad(clave), fecha });
  },
});

/** Acciones de cada evento, separadas del consumidor de SQS para probarlas sin colas. */
export const manejadoresDeEventos = (dep: Dependencias) => ({
  // Solo se rechazan las solicitudes creadas antes del evento: si el perro volvió a estar disponible,
  // un evento tardío no debe tocar las nuevas.
  PerroAdoptado: async (e: { fecha: string; datos: { idPerro: string } }) => {
    await rechazarPendientesDelPerro(dep, e.datos.idPerro, e.fecha);
  },
  PerroEliminado: async (e: { fecha: string; datos: { idPerro: string } }) => {
    await rechazarPendientesDelPerro(dep, e.datos.idPerro, e.fecha);
  },
  CuentaEliminada: async (e: { datos: { idUsuario: string } }) => {
    await rechazarPendientesDeLaCuenta(dep, e.datos.idUsuario);
  },
});

export const crearConsumidor = (dep: Dependencias) => {
  const acciones = manejadoresDeEventos(dep);
  return crearConsumidorSqs({
    servicio: "requests",
    idempotencia: idempotenciaDynamo(dep),
    orden: ordenDynamo(dep),
    manejadores: {
      PerroAdoptado: (e) => acciones.PerroAdoptado(e),
      PerroEliminado: (e) => acciones.PerroEliminado(e),
      CuentaEliminada: { entidad: (e) => `cuenta#${e.datos.idUsuario}`, aplicar: (e) => acciones.CuentaEliminada(e) },
    },
  });
};
