import type { AccesoDynamo } from "@adogtame/shared/outbox-dynamo";
import { type Almacen, type Condicion, type Item, type OperacionTx, TransaccionCancelada } from "../src/lib/almacen.js";
import { INDICES } from "../src/lib/claves.js";

/**
 * Almacén en memoria con la misma semántica que usa el código: transacciones de todo o nada con
 * condiciones, índices dispersos (un elemento sin el atributo de clave no aparece) y orden por clave.
 */
export const crearAlmacenMemoria = () => {
  const items = new Map<string, Item>();
  const clave = (pk: string, sk: string) => `${pk}\u0000${sk}`;
  const copia = <T>(x: T): T => structuredClone(x);

  const cumple = (actual: Item | undefined, c?: Condicion) => {
    if (!c) return true;
    if (c.tipo === "noExiste") return actual === undefined;
    if (c.tipo === "existe") return actual !== undefined;
    return actual !== undefined && JSON.stringify(actual[c.atributo]) === JSON.stringify(c.valor);
  };

  const outbox: AccesoDynamo = {
    async consultarPendientes(_tabla, limite) {
      return [...items.values()]
        .filter((i) => i.pendiente !== undefined)
        .sort((a, b) => String(a.fecha).localeCompare(String(b.fecha)))
        .slice(0, limite)
        .map(copia);
    },
    async marcarEnviado(_tabla, pk, fechaEnvio) {
      const i = items.get(clave(pk, "EVENTO"));
      if (i) {
        delete i.pendiente;
        i.fechaEnvio = fechaEnvio;
      }
    },
  };

  const almacen: Almacen = {
    tabla: "requests-test",
    outbox,
    async obtener(pk, sk) {
      const i = items.get(clave(pk, sk));
      return i ? copia(i) : undefined;
    },
    async consultar({ indice, pk, skPrefijo, descendente, limite, filtro }) {
      const k = indice ? INDICES[indice] : { pk: "pk", sk: "sk" };
      let r = [...items.values()].filter((i) => i[k.pk] === pk && (!skPrefijo || String(i[k.sk]).startsWith(skPrefijo)));
      if (filtro) r = r.filter((i) => JSON.stringify(i[filtro.atributo]) === JSON.stringify(filtro.valor));
      r.sort((a, b) => String(a[k.sk]).localeCompare(String(b[k.sk])));
      if (descendente) r.reverse();
      return (limite ? r.slice(0, limite) : r).map(copia);
    },
    async transaccion(ops: OperacionTx[]) {
      if (ops.length > 100) throw new Error("Una transacción admite como máximo 100 operaciones.");
      const vistas = new Set<string>();
      ops.forEach((op, i) => {
        const k = op.tipo === "poner" ? clave(op.item.pk, op.item.sk) : clave(op.pk, op.sk);
        if (vistas.has(k)) throw new Error(`Operaciones duplicadas sobre el mismo elemento (${i})`);
        vistas.add(k);
      });
      ops.forEach((op, i) => {
        const k = op.tipo === "poner" ? clave(op.item.pk, op.item.sk) : clave(op.pk, op.sk);
        const condicion = op.tipo === "actualizar" && !op.condicion ? ({ tipo: "existe" } as const) : op.condicion;
        if (!cumple(items.get(k), condicion)) throw new TransaccionCancelada(i);
      });
      for (const op of ops) {
        if (op.tipo === "poner") items.set(clave(op.item.pk, op.item.sk), copia(op.item));
        else if (op.tipo === "borrar") items.delete(clave(op.pk, op.sk));
        else {
          const i = items.get(clave(op.pk, op.sk))!;
          Object.assign(i, copia(op.poner ?? {}));
          for (const q of op.quitar ?? []) delete i[q];
        }
      }
    },
    async poner(item) {
      items.set(clave(item.pk, item.sk), copia(item));
    },
  };
  return { almacen, items };
};
