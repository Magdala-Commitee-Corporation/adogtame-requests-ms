/**
 * Capa de datos de `Requests`: una interfaz pequeña sobre DynamoDB que se puede reemplazar por una
 * versión en memoria en las pruebas. Las condiciones se limitan a las que usa el diseño:
 * no existe, existe e igualdad de un atributo.
 */
import type { AccesoDynamo } from "@adogtame/shared/outbox-dynamo";
import type { NombreIndice } from "./claves.js";

export type Item = Record<string, unknown> & { pk: string; sk: string };

export type Condicion =
  | { tipo: "noExiste" }
  | { tipo: "existe" }
  | { tipo: "igual"; atributo: string; valor: unknown };

export type OperacionTx =
  | { tipo: "poner"; item: Item; condicion?: Condicion }
  | { tipo: "actualizar"; pk: string; sk: string; poner?: Record<string, unknown>; quitar?: readonly string[]; condicion?: Condicion }
  | { tipo: "borrar"; pk: string; sk: string; condicion?: Condicion };

/** Una condición de la transacción no se cumplió. `indice` es la operación que falló (`-1` si se desconoce). */
export class TransaccionCancelada extends Error {
  constructor(readonly indice: number) {
    super(`Transacción cancelada (operación ${indice})`);
    this.name = "TransaccionCancelada";
  }
}

export interface ConsultaAlmacen {
  indice?: NombreIndice;
  pk: string;
  /** Prefijo de la clave de orden. */
  skPrefijo?: string;
  descendente?: boolean;
  limite?: number;
  /** Filtro de igualdad sobre un atributo (se aplica después de leer). */
  filtro?: { atributo: string; valor: unknown };
}

export interface Almacen {
  /** `consistente`: lectura fuertemente consistente (obligatoria para los candados). */
  obtener(pk: string, sk: string, opciones?: { consistente?: boolean }): Promise<Item | undefined>;
  consultar(consulta: ConsultaAlmacen): Promise<Item[]>;
  /** Todo o nada. Lanza `TransaccionCancelada` si falla una condición. Máximo 100 operaciones. */
  transaccion(operaciones: OperacionTx[]): Promise<void>;
  poner(item: Item): Promise<void>;
  /** Acceso del outbox (índice `Pendientes`). */
  outbox: AccesoDynamo;
  /** Nombre de la tabla (para los elementos del outbox). */
  tabla: string;
}

export const MAX_OPERACIONES_TX = 100;
