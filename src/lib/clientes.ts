import { ApiError, dependenciaNoDisponible } from "@adogtame/shared";

/**
 * Un error interno del otro servicio (`ERROR_INTERNO`, por ejemplo una operación aún sin implementar) no es
 * un error de esta petición: se informa como `DEPENDENCIA_NO_DISPONIBLE` (adog_MS.md §2.3).
 */
export const conErroresComoDependencia = <C extends { llamar: (...args: any[]) => Promise<any> }>(cliente: C): C =>
  ({
    llamar: async (...args: unknown[]) => {
      try {
        return await cliente.llamar(...args);
      } catch (error) {
        if (error instanceof ApiError && error.codigo === "ERROR_INTERNO") throw dependenciaNoDisponible(502);
        throw error;
      }
    },
  }) as C;
