/**
 * Requests en local, sin AWS: almacén real (`src/lib/dynamo.ts`) sobre DynamoDB Local (compose.yaml).
 *   docker compose up -d && npx tsx scripts/local.ts
 * Sustituidos: Auth y Dogs (usuarios y perros de ejemplo), S3 (fotos en memoria) y SNS/SES (en la consola).
 * La sesión se simula con `x-demo-usuario: ana | luis | rosa | refugio | admin`; sin la cabecera, visitante.
 * Ana publica los perros; Luis y Rosa son adoptantes.
 * Las solicitudes viven en el contenedor y el estado de los perros en este proceso: al reiniciarlo, los perros
 * vuelven a «disponible». Para empezar de cero: docker compose restart, y volver a iniciar.
 */
import { createServer } from "node:http";
import { setTimeout as esperar } from "node:timers/promises";
import { CreateTableCommand, DynamoDBClient, ListTablesCommand, ResourceInUseException, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { Identidad } from "@adogtame/shared";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import { createApp } from "./src/app.js";
import { crearAlmacenDynamo } from "./src/lib/dynamo.js";
import { crearFotosFalsas, crearMundo, identidad } from "./test/helpers.js";

const PUERTO = Number(process.env.PORT ?? 3003);
const TABLA = "requests-local";
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}` as const;
const usuarios: Record<string, Identidad> = {
  ana: identidad("MIEMBRO", id(1)),
  luis: identidad("MIEMBRO", id(2)),
  rosa: identidad("MIEMBRO", id(3)),
  refugio: identidad("REFUGIO", id(4)),
  admin: identidad("ADMINISTRADOR", id(9)),
};

// Cliente fijo a la base local, con credenciales falsas: nunca llega a AWS aunque haya un perfil configurado.
const endpoint = process.env.DYNAMODB_LOCAL ?? "http://localhost:8001";
if (!["localhost", "127.0.0.1"].includes(new URL(endpoint).hostname)) throw new Error(`Solo se admite una base local: ${endpoint}`);
const dynamo = new DynamoDBClient({ endpoint, region: "us-east-1", credentials: { accessKeyId: "local", secretAccessKey: "local" }, maxAttempts: 1 });
const doc = DynamoDBDocumentClient.from(dynamo, { marshallOptions: { removeUndefinedValues: true } });

/** Espera al contenedor y crea la tabla si no existe. Repite la de `sst.config.ts`: si cambia allí, cambia aquí. */
const prepararTabla = async () => {
  for (let intento = 1; ; intento++) {
    try {
      await dynamo.send(new ListTablesCommand({}));
      break;
    } catch (error) {
      if (intento === 15) throw new Error(`DynamoDB Local no responde en ${endpoint}. Ejecuta: docker compose up -d`, { cause: error });
      await esperar(1000);
    }
  }
  const clave = (hash: string, range?: string) => [
    { AttributeName: hash, KeyType: "HASH" as const },
    ...(range ? [{ AttributeName: range, KeyType: "RANGE" as const }] : []),
  ];
  const indices: Record<string, [string, string?]> = {
    Pendientes: ["pendiente", "fecha"],
    PorSolicitante: ["gsi1pk", "gsi1sk"],
    PorPublicador: ["gsi2pk", "gsi2sk"],
    PendientesPorPerro: ["gsi3pk", "gsi3sk"],
    ColaVerificacion: ["gsi4pk", "gsi4sk"],
  };
  const atributos = new Set(["pk", "sk", ...Object.values(indices).flat().filter((a) => a !== undefined)]);
  try {
    await dynamo.send(
      new CreateTableCommand({
        TableName: TABLA,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [...atributos].map((AttributeName) => ({ AttributeName, AttributeType: "S" as const })),
        KeySchema: clave("pk", "sk"),
        GlobalSecondaryIndexes: Object.entries(indices).map(([IndexName, [hash, range]]) => ({
          IndexName,
          KeySchema: clave(hash, range),
          Projection: { ProjectionType: "ALL" as const },
        })),
      }),
    );
    await waitUntilTableExists({ client: dynamo, maxWaitTime: 30 }, { TableName: TABLA });
  } catch (error) {
    if (!(error instanceof ResourceInUseException)) throw error; // ya existía: se conservan sus datos
  }
};
await prepararTabla();

const mundo = crearMundo();
mundo.agregarUsuario({ idUsuario: id(1), nombre: "Ana Pérez", correo: "ana@example.com" });
mundo.agregarUsuario({ idUsuario: id(2), nombre: "Luis Mora", correo: "luis@example.com", telefono: "0982223334" });
mundo.agregarUsuario({ idUsuario: id(3), nombre: "Rosa Vega", correo: "rosa@example.com", telefono: "0983334445" });
mundo.cuentasConCorreo.add("ana@example.com");
mundo.agregarPerro({ idPerro: id(101), nombre: "Luna", idPublicador: id(1) });
mundo.agregarPerro({ idPerro: id(102), nombre: "Rocky", idPublicador: id(1) });
mundo.agregarPerro({ idPerro: id(103), nombre: "Toby", idPublicador: id(1) });

const app = createApp({
  almacen: crearAlmacenDynamo(TABLA, doc),
  auth: mundo.auth,
  dogs: mundo.dogs,
  almacenamiento: crearFotosFalsas().almacenamiento,
  // Hace de Dogs: al aceptar una solicitud, el perro pasa a adoptado.
  publicar: async (evento) => {
    console.log("EVENTO", JSON.stringify(evento));
    const perro = evento.tipo === "AdopcionAceptada" ? mundo.perros.get((evento.datos as { idPerro: string }).idPerro) : undefined;
    if (perro) perro.estado = "adoptado";
  },
  webBase: "http://localhost:5173",
  ahora: () => new Date(),
  stage: "local",
});

/** Adapta node:http a la app de Hono, entregando la identidad como lo haría el autorizador de API Gateway. */
createServer(async (req, res) => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const trozos: Buffer[] = [];
  for await (const t of req) trozos.push(t as Buffer);
  const conCuerpo = req.method !== "GET" && req.method !== "HEAD" && trozos.length > 0;
  const peticion = new Request(`http://localhost:${PUERTO}${req.url}`, { method: req.method, headers, body: conCuerpo ? Buffer.concat(trozos) : undefined });
  const identidad = usuarios[headers.get("x-demo-usuario") ?? ""] ?? null;
  const r = await app.fetch(peticion, entornoConIdentidad(identidad));
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
  console.log(`${req.method} ${req.url} -> ${r.status}`);
}).listen(PUERTO, "127.0.0.1", () => console.log(`Listo en http://localhost:${PUERTO}`));