import { DynamoDBClient, type TransactionCanceledException } from "@aws-sdk/client-dynamodb";
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  type TransactWriteCommandInput,
  TransactWriteCommand,
} from "@aws-sdk/lib-dynamodb";
import { accesoDynamoDocumentClient } from "@adogtame/shared/outbox-dynamo";
import { type Almacen, type Condicion, type Item, type OperacionTx, TransaccionCancelada } from "./almacen.js";
import { INDICES } from "./claves.js";

type ItemTx = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

const condicion = (c?: Condicion) => {
  if (!c) return {};
  if (c.tipo === "noExiste") return { ConditionExpression: "attribute_not_exists(pk)" };
  if (c.tipo === "existe") return { ConditionExpression: "attribute_exists(pk)" };
  return {
    ConditionExpression: "#c = :c",
    ExpressionAttributeNames: { "#c": c.atributo },
    ExpressionAttributeValues: { ":c": c.valor },
  };
};

const aElementoTx = (tabla: string, op: OperacionTx): ItemTx => {
  if (op.tipo === "poner") return { Put: { TableName: tabla, Item: op.item, ...condicion(op.condicion) } };
  if (op.tipo === "borrar") return { Delete: { TableName: tabla, Key: { pk: op.pk, sk: op.sk }, ...condicion(op.condicion) } };
  const nombres: Record<string, string> = {};
  const valores: Record<string, unknown> = {};
  const sets = Object.entries(op.poner ?? {}).map(([k, v], i) => {
    nombres[`#s${i}`] = k;
    valores[`:s${i}`] = v;
    return `#s${i} = :s${i}`;
  });
  const quita = (op.quitar ?? []).map((k, i) => {
    nombres[`#r${i}`] = k;
    return `#r${i}`;
  });
  const base = condicion(op.condicion);
  if (base.ExpressionAttributeNames) Object.assign(nombres, base.ExpressionAttributeNames);
  if (base.ExpressionAttributeValues) Object.assign(valores, base.ExpressionAttributeValues);
  const expresion = [sets.length ? `SET ${sets.join(", ")}` : "", quita.length ? `REMOVE ${quita.join(", ")}` : ""].filter(Boolean).join(" ");
  return {
    Update: {
      TableName: tabla,
      Key: { pk: op.pk, sk: op.sk },
      UpdateExpression: expresion,
      ExpressionAttributeNames: nombres,
      ...(Object.keys(valores).length ? { ExpressionAttributeValues: valores } : {}),
      ConditionExpression: base.ConditionExpression ?? "attribute_exists(pk)",
    },
  };
};

export const crearAlmacenDynamo = (tabla: string, cliente?: DynamoDBDocumentClient): Almacen => {
  const doc = cliente ?? DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
  return {
    tabla,
    outbox: accesoDynamoDocumentClient(doc),
    async obtener(pk, sk, { consistente = false } = {}) {
      const r = await doc.send(new GetCommand({ TableName: tabla, Key: { pk, sk }, ConsistentRead: consistente }));
      return r.Item as Item | undefined;
    },
    async consultar({ indice, pk, skPrefijo, descendente, limite, filtro }) {
      const claves = indice ? INDICES[indice] : { pk: "pk", sk: "sk" };
      const nombres: Record<string, string> = { "#pk": claves.pk };
      const valores: Record<string, unknown> = { ":pk": pk };
      let clave = "#pk = :pk";
      if (skPrefijo) {
        nombres["#sk"] = claves.sk;
        valores[":sk"] = skPrefijo;
        clave += " AND begins_with(#sk, :sk)";
      }
      if (filtro) {
        nombres["#f"] = filtro.atributo;
        valores[":f"] = filtro.valor;
      }
      const items: Item[] = [];
      let siguiente: Record<string, unknown> | undefined;
      do {
        const r = await doc.send(
          new QueryCommand({
            TableName: tabla,
            IndexName: indice,
            KeyConditionExpression: clave,
            ...(filtro ? { FilterExpression: "#f = :f" } : {}),
            ExpressionAttributeNames: nombres,
            ExpressionAttributeValues: valores,
            ScanIndexForward: !descendente,
            ...(limite !== undefined ? { Limit: limite } : {}),
            ExclusiveStartKey: siguiente,
          }),
        );
        items.push(...((r.Items ?? []) as Item[]));
        siguiente = r.LastEvaluatedKey;
      } while (siguiente && (limite === undefined || items.length < limite));
      return limite === undefined ? items : items.slice(0, limite);
    },
    async transaccion(operaciones) {
      const elementos = operaciones.map((o) => aElementoTx(tabla, o));
      for (let intento = 1; ; intento++) {
        try {
          await doc.send(new TransactWriteCommand({ TransactItems: elementos }));
          return;
        } catch (error) {
          if ((error as Error).name !== "TransactionCanceledException") throw error;
          const razones = (error as TransactionCanceledException).CancellationReasons ?? [];
          const i = razones.findIndex((r) => r.Code === "ConditionalCheckFailed");
          if (i >= 0) throw new TransaccionCancelada(i);
          // Conflicto con otra transacción en curso: se reintenta un par de veces.
          if (intento >= 3) throw error;
        }
      }
    },
    async poner(item) {
      await doc.send(new PutCommand({ TableName: tabla, Item: item }));
    },
  };
};
