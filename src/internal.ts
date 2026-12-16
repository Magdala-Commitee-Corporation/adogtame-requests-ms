/** Operaciones internas de Requests (adog_MS.md §5.5), expuestas por la función `Internal`. */
import { crearManejadorInterno, type ImplementacionesInternas } from "@adogtame/shared/internal";
import { rechazarPendientesDelPerro } from "./adopciones.js";
import type { Dependencias } from "./deps.js";
import { candadoRefugio } from "./lib/claves.js";

export const operacionesRequests = (dep: Dependencias): ImplementacionesInternas<"requests"> => ({
  rechazarPendientesDelPerro: async ({ idPerro }) => ({ rechazadas: await rechazarPendientesDelPerro(dep, idPerro) }),
  // Lectura del candado: fuertemente consistente (sostiene la unicidad del correo, flujo F1).
  existeSolicitudRefugioPendiente: async ({ correo }) => {
    const k = candadoRefugio(correo);
    return { existe: (await dep.almacen.obtener(k.pk, k.sk, { consistente: true })) !== undefined };
  },
});

export const crearInternal = (dep: Dependencias) => crearManejadorInterno("requests", operacionesRequests(dep));
