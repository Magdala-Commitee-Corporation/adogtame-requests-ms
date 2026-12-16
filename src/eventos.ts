/**
 * Consumidor de eventos de Requests (adog_MS.md §5.6, §7). Idempotente por `idEvento` y atento al
 * orden: un evento más antiguo que el último aplicado a la misma cuenta se ignora.
 */
import { type PlantillaCorreo, crearLogger, dependenciaNoDisponible, enmascararCorreo } from "@adogtame/shared";
import { crearConsumidorEventos, type Idempotencia, type OrdenPorFecha } from "@adogtame/shared/events";
import { rechazarPendientesDeLaCuenta, rechazarPendientesDelPerro } from "./adopciones.js";
import type { Dependencias } from "./deps.js";
import { rechazarVerificacionDeLaCuenta } from "./verificaciones.js";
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
    // I0.2, decisión 3: su solicitud de rescatista pendiente pasa a rechazada, sin correo.
    await rechazarVerificacionDeLaCuenta(dep, e.datos.idUsuario);
  },
  // Resultado de una verificación (los enlaces los envía Auth). SES falla → el registro vuelve a la cola.
  CorreoSolicitado: async (e: { datos: { plantilla: PlantillaCorreo; para: string; datos: Record<string, string> } }) => {
    if (!dep.correo) throw dependenciaNoDisponible();
    if (process.env.EMAIL_LOG_LINKS === "true") {
      // Solo dev: SES está en sandbox y estos correos no llevan enlace; se deja constancia en el registro.
      crearLogger("requests").info("correo de resultado (solo dev)", {
        plantilla: e.datos.plantilla,
        destinatario: enmascararCorreo(e.datos.para),
        tipo: e.datos.datos.tipo,
      });
    }
    await dep.correo.enviar({ plantilla: e.datos.plantilla, para: e.datos.para, datos: e.datos.datos });
  },
});

export const crearConsumidor = (dep: Dependencias) => {
  const acciones = manejadoresDeEventos(dep);
  return crearConsumidorEventos({
    servicio: "requests",
    idempotencia: idempotenciaDynamo(dep),
    orden: ordenDynamo(dep),
    manejadores: {
      PerroAdoptado: (e) => acciones.PerroAdoptado(e),
      PerroEliminado: (e) => acciones.PerroEliminado(e),
      CorreoSolicitado: (e) => acciones.CorreoSolicitado(e),
      CuentaEliminada: { entidad: (e) => `cuenta#${e.datos.idUsuario}`, aplicar: (e) => acciones.CuentaEliminada(e) },
    },
  });
};
