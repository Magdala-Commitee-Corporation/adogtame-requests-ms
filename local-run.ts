/**
 * Requests en local, sin AWS: almacén real (`src/lib/dynamo.ts`) sobre DynamoDB Local (docker compose up -d).
 *   npx tsx local-run.ts               aislado: Auth y Dogs simulados (API client)
 *   npx tsx local-run.ts --conectado   con los otros tres servicios encendidos y la sesión real (web local)
 * Sustituidos: S3 (fotos en memoria) y SNS/SES (en la consola).
 * Aislado, la sesión se simula con `x-demo-usuario: ana | luis | rosa | refugio | admin`; sin la cabecera, visitante.
 * Ana publica los perros; Luis y Rosa son adoptantes.
 * Las solicitudes viven en el contenedor; los perros y las cuentas, en procesos que se vacían al cerrarse.
 * Para empezar de cero: docker compose restart, y volver a iniciar.
 */
import { createServer } from "node:http";
import { setTimeout as esperar } from "node:timers/promises";
import { CreateTableCommand, DynamoDBClient, ListTablesCommand, ResourceInUseException, waitUntilTableExists } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { Identidad } from "@adogtame/shared";
import { type Servicio, SERVICIOS } from "@adogtame/shared/contracts";
import type { EventoSalida } from "@adogtame/shared/events";
import { conErroresComoDependencia, crearClienteInterno, type RespuestaInterna } from "@adogtame/shared/internal";
import { crearAlmacenamientoS3 } from "@adogtame/shared/storage";
import { entornoConIdentidad } from "@adogtame/shared/testing";
import type { SQSEvent } from "aws-lambda";
import { createApp } from "./src/app.js";
import type { Dependencias } from "./src/deps.js";
import { crearConsumidor } from "./src/eventos.js";
import { crearInternal } from "./src/internal.js";
import { crearAlmacenDynamo } from "./src/lib/dynamo.js";
import { crearMundo, identidad } from "./test/helpers.js";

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

// ---------- Conexión con los demás `local-run.ts` (solo con --conectado) ----------

const CONECTADO = process.argv.includes("--conectado");
const PUERTOS: Record<Servicio, number> = { auth: 3001, dogs: 3002, requests: 3003, recommendation: 3004 };
const enviar = async (servicio: Servicio, ruta: string, cuerpo: unknown, signal?: AbortSignal) => {
  const r = await fetch(`http://127.0.0.1:${PUERTOS[servicio]}${ruta}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(cuerpo),
    signal,
  });
  if (!r.ok) throw new Error(`${servicio} respondió ${r.status}`);
  return r.json();
};
/** El mismo cliente interno de producción; solo cambia la invocación de Lambda por HTTP local. */
const clienteDe = <S extends Servicio>(servicio: S) =>
  crearClienteInterno(servicio, {
    llamante: "requests",
    funcion: () => servicio,
    invocar: (_, carga, signal) => enviar(servicio, "/_local/interno", carga, signal) as Promise<RespuestaInterna>,
  });
/** Hace de SNS: muestra cada evento y lo entrega a los demás servicios. Los correos solo se muestran. */
const publicar = async (evento: EventoSalida) => {
  console.log("EVENTO", JSON.stringify(evento));
  // Aislado hace de Dogs: al aceptar una solicitud, el perro pasa a adoptado.
  const perro = evento.tipo === "AdopcionAceptada" ? mundo.perros.get((evento.datos as { idPerro: string }).idPerro) : undefined;
  if (perro) perro.estado = "adoptado";
  if (!CONECTADO || evento.tipo === "CorreoSolicitado") return;
  for (const s of SERVICIOS.filter((x) => x !== "requests"))
    await enviar(s, "/_local/eventos", evento).catch((e) => console.log(`AVISO ${evento.tipo} no llegó a ${s}: ${e.message}`));
};
/** Con --conectado, la sesión real: la cookie se valida en Auth, como hace el autorizador. */
const identidadDe = async (h: Headers): Promise<Identidad | null> => {
  if (!CONECTADO) return usuarios[h.get("x-demo-usuario") ?? ""] ?? null;
  const token = h.get("cookie")?.match(/(?:^|;\s*)adog_sesion=([^;]+)/)?.[1];
  return token ? (await clienteDe("auth").llamar("validarSesion", { token })).identidad : null;
};

/** Hace de S3, en memoria. La validación y las claves son las del adaptador real. */
const fotos = new Map<string, Uint8Array>();
const almacenFotos = crearAlmacenamientoS3({
  bucket: "local",
  dominio: "localhost:5173",
  cliente: {
    send: async ({ input }: { input: { Key: string; Body?: Uint8Array; CopySource?: string } }) => {
      if (input.Body) return void fotos.set(input.Key, input.Body);
      if (!input.CopySource) return void fotos.delete(input.Key);
      const origen = fotos.get(input.CopySource.replace("local/", ""));
      if (!origen) throw Object.assign(new Error("NoSuchKey"), { name: "NoSuchKey" });
      fotos.set(input.Key, origen);
    },
  } as never,
});

// ---------- Servicio ----------

const dep: Dependencias = {
  almacen: crearAlmacenDynamo(TABLA, doc),
  auth: CONECTADO ? conErroresComoDependencia(clienteDe("auth")) : mundo.auth,
  dogs: CONECTADO ? conErroresComoDependencia(clienteDe("dogs")) : mundo.dogs,
  almacenamiento: almacenFotos,
  correo: { enviar: async () => undefined }, // los correos ya salen en la consola al publicarse
  publicar,
  webBase: "http://localhost:5173",
  ahora: () => new Date(),
  stage: "local",
};
const app = createApp(dep);
const interno = crearInternal(dep);
const consumidor = crearConsumidor(dep);
/** Aplica un evento con el consumidor real; si falla lanza, y quien lo publicó lo avisa. */
const recibir = async (cuerpo: string) => {
  const r = await consumidor({ Records: [{ messageId: "local", body: cuerpo }] } as SQSEvent);
  if (r.batchItemFailures.length) throw new Error("falló el evento");
  return {};
};

createServer(async (req, res) => {
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  const trozos: Buffer[] = [];
  for await (const t of req) trozos.push(t as Buffer);
  const cuerpo = Buffer.concat(trozos);
  const ruta = req.url ?? "/";
  const responder = (estado: number, datos: unknown) => void res.writeHead(estado, { "content-type": "application/json" }).end(JSON.stringify(datos));
  try {
    if (ruta.startsWith("/fotos/")) {
      const foto = fotos.get(ruta.slice("/fotos/".length));
      return void (foto ? res.writeHead(200, { "content-type": `image/${ruta.split(".").pop()!.replace("jpg", "jpeg")}` }).end(foto) : responder(404, {}));
    }
    // Lo que en AWS son las funciones `Internal` y `Events`.
    if (CONECTADO && ruta === "/_local/interno") return responder(200, await interno(JSON.parse(cuerpo.toString())));
    if (CONECTADO && ruta === "/_local/eventos") return responder(200, await recibir(cuerpo.toString()));
    const conCuerpo = req.method !== "GET" && req.method !== "HEAD" && cuerpo.length > 0;
    const peticion = new Request(`http://localhost:${PUERTO}${ruta}`, { method: req.method, headers, body: conCuerpo ? cuerpo : undefined });
    const r = await app.fetch(peticion, entornoConIdentidad(await identidadDe(headers)));
    res.writeHead(r.status, Object.fromEntries(r.headers)).end(Buffer.from(await r.arrayBuffer()));
    console.log(`${req.method} ${ruta} -> ${r.status}`);
  } catch (error) {
    console.error(`${req.method} ${ruta} -> 502`, error);
    responder(502, { codigo: "DEPENDENCIA_NO_DISPONIBLE", mensaje: "Un servicio local no responde. Revisa que los cuatro estén encendidos." });
  }
}).listen(PUERTO, "127.0.0.1", () => console.log(`Listo en http://localhost:${PUERTO}${CONECTADO ? " (conectado)" : ""}`));
