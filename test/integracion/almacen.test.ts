/**
 * Integración del almacén real (`src/lib/dynamo.ts`) con DynamoDB Local (`compose.yaml`): transacciones,
 * índices y el flujo de adopción por la API. `Auth` y `Dogs` siguen simulados.
 * La tabla repite la de `sst.config.ts`: si cambia allí, hay que cambiarla aquí.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { setTimeout as esperar } from "node:timers/promises";
import { CreateTableCommand, DeleteTableCommand, DynamoDBClient, ListTablesCommand, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { TransaccionCancelada } from "../../src/lib/almacen.js";
import { crearAlmacenDynamo } from "../../src/lib/dynamo.js";
import { crearEntorno, identidad } from "../helpers.js";

// Se detiene antes de cualquier llamada si la base no es local.
const endpoint = process.env.AWS_ENDPOINT_URL_DYNAMODB;
if (!endpoint || !["localhost", "127.0.0.1"].includes(new URL(endpoint).hostname)) {
  throw new Error(`Las pruebas de integración solo corren contra DynamoDB local; endpoint: ${endpoint ?? "sin definir"}`);
}

const tabla = `requests-it-${Date.now()}`;
const admin = new DynamoDBClient({ endpoint });
// Sin cliente explícito: se prueba la misma configuración que usa la Lambda.
const almacen = crearAlmacenDynamo(tabla);

/** El contenedor puede tardar unos segundos en aceptar peticiones. */
const esperarBase = async () => {
  for (let intento = 1; ; intento++) {
    try {
      await admin.send(new ListTablesCommand({}));
      return;
    } catch (error) {
      if (intento === 30) throw error;
      await esperar(1000);
    }
  }
};

const indices: Record<string, [string, string]> = {
  Pendientes: ["pendiente", "fecha"],
  PorSolicitante: ["gsi1pk", "gsi1sk"],
  PorPublicador: ["gsi2pk", "gsi2sk"],
  PendientesPorPerro: ["gsi3pk", "gsi3sk"],
  ColaVerificacion: ["gsi4pk", "gsi4sk"],
};
const claves = (hash: string, range: string) => [
  { AttributeName: hash, KeyType: "HASH" as const },
  { AttributeName: range, KeyType: "RANGE" as const },
];

before(async () => {
  await esperarBase();
  await admin.send(
    new CreateTableCommand({
      TableName: tabla,
      BillingMode: "PAY_PER_REQUEST",
      AttributeDefinitions: ["pk", "sk", ...Object.values(indices).flat()].map((AttributeName) => ({ AttributeName, AttributeType: "S" as const })),
      KeySchema: claves("pk", "sk"),
      GlobalSecondaryIndexes: Object.entries(indices).map(([IndexName, [hash, range]]) => ({
        IndexName,
        KeySchema: claves(hash, range),
        Projection: { ProjectionType: "ALL" as const },
      })),
    }),
  );
  await waitUntilTableExists({ client: admin, maxWaitTime: 30 }, { TableName: tabla });
});

after(async () => {
  await admin.send(new DeleteTableCommand({ TableName: tabla }));
  admin.destroy();
});

describe("almacén en DynamoDB", () => {
  test("lee lo escrito y devuelve undefined si no existe", async () => {
    await almacen.poner({ pk: "A#1", sk: "A", valor: 1 });
    assert.deepEqual(await almacen.obtener("A#1", "A", { consistente: true }), { pk: "A#1", sk: "A", valor: 1 });
    assert.equal(await almacen.obtener("A#2", "A"), undefined);
  });

  test("una transacción es todo o nada e indica qué condición falló", async () => {
    await almacen.poner({ pk: "T#1", sk: "T", estado: "pendiente" });
    await assert.rejects(
      almacen.transaccion([
        { tipo: "poner", item: { pk: "T#2", sk: "T" }, condicion: { tipo: "noExiste" } },
        { tipo: "actualizar", pk: "T#1", sk: "T", poner: { estado: "aceptada" }, condicion: { tipo: "igual", atributo: "estado", valor: "otro" } },
      ]),
      (error: unknown) => error instanceof TransaccionCancelada && error.indice === 1,
    );
    assert.equal(await almacen.obtener("T#2", "T"), undefined);
    assert.equal((await almacen.obtener("T#1", "T"))?.estado, "pendiente");
  });

  test("actualiza, quita atributos y borra con condición", async () => {
    await almacen.poner({ pk: "U#1", sk: "U", gsi4pk: "COLA", gsi4sk: "1", estado: "pendiente" });
    await almacen.transaccion([{ tipo: "actualizar", pk: "U#1", sk: "U", poner: { estado: "hecha" }, quitar: ["gsi4pk", "gsi4sk"] }]);
    assert.deepEqual(await almacen.obtener("U#1", "U"), { pk: "U#1", sk: "U", estado: "hecha" });
    await almacen.transaccion([{ tipo: "borrar", pk: "U#1", sk: "U", condicion: { tipo: "existe" } }]);
    assert.equal(await almacen.obtener("U#1", "U"), undefined);
  });

  test("consulta un índice con prefijo, orden, límite y filtro", async () => {
    for (const n of [1, 2, 3]) {
      await almacen.poner({ pk: `Q#${n}`, sk: "Q", gsi1pk: "USER#q", gsi1sk: `ADOPT#${n}`, par: n % 2 === 0 });
    }
    const consulta = { indice: "PorSolicitante" as const, pk: "USER#q", skPrefijo: "ADOPT#" };
    assert.deepEqual((await almacen.consultar({ ...consulta, descendente: true, limite: 2 })).map((i) => i.pk), ["Q#3", "Q#2"]);
    assert.deepEqual((await almacen.consultar({ ...consulta, filtro: { atributo: "par", valor: false } })).map((i) => i.pk), ["Q#1", "Q#3"]);
  });
});

describe("adopción por la API sobre DynamoDB", () => {
  const preparar = () => {
    const e = crearEntorno({ almacen });
    const publicador = identidad("MIEMBRO");
    const perro = e.mundo.agregarPerro({ idPublicador: publicador.idUsuario });
    const adoptante = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: adoptante.idUsuario });
    const solicitar = () => e.pedir(adoptante, "POST", "/adoptions", { idPerro: perro.idPerro, confirmacion: true });
    return { e, publicador, solicitar, adoptante };
  };

  test("dos solicitudes simultáneas: solo una se crea", async () => {
    const { solicitar } = preparar();
    const r = await Promise.all([solicitar(), solicitar()]);
    assert.deepEqual(r.map((x) => x.estado).sort(), [201, 409]);
  });

  test("rechazar libera el candado y permite volver a solicitar", async () => {
    const { e, publicador, solicitar } = preparar();
    const primera = await solicitar();
    assert.equal(primera.estado, 201);
    assert.equal((await e.pedir(publicador, "POST", `/adoptions/${primera.cuerpo.idSolicitud}/reject`)).estado, 204);
    assert.equal((await solicitar()).estado, 201);
  });

  test("el outbox escrito en la transacción se publica y sale del índice de pendientes", async () => {
    const { solicitar } = preparar();
    assert.equal((await solicitar()).estado, 201);
    // La publicación ocurre después de responder.
    for (let intento = 0; intento < 20 && (await almacen.outbox.consultarPendientes(tabla, 10)).length; intento++) await esperar(100);
    assert.deepEqual(await almacen.outbox.consultarPendientes(tabla, 10), []);
  });
});
