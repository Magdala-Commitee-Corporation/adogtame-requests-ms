import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { SQSEvent } from "aws-lambda";
import { crearConsumidor } from "../src/eventos.js";
import { type Entorno, crearEntorno, identidad, uuid } from "./helpers.js";

/** Evento de SNS dentro de un registro de SQS, como lo entrega la cola. */
export const registro = (tipo: string, datos: unknown, { idEvento = uuid(), fecha = new Date().toISOString() } = {}): SQSEvent => ({
  Records: [
    {
      messageId: uuid(),
      body: JSON.stringify({
        Message: JSON.stringify({ idEvento, tipo, fecha, datos }),
        MessageAttributes: { tipo: { Type: "String", Value: tipo } },
      }),
    } as never,
  ],
});

const estados = (e: Entorno) =>
  Object.fromEntries([...e.items.values()].filter((i) => i.sk === "ADOPT").map((i) => [i.idSolicitud as string, i.estado as string]));

const solicitar = async (e: Entorno, quien: ReturnType<typeof identidad>, idPerro: string) =>
  (await e.pedir(quien, "POST", "/adoptions", { idPerro, confirmacion: true })).cuerpo.idSolicitud as string;

describe("eventos de Dogs", () => {
  it("PerroAdoptado y PerroEliminado rechazan las pendientes del perro", async () => {
    for (const tipo of ["PerroAdoptado", "PerroEliminado"]) {
      const e = crearEntorno();
      const pub = identidad("MIEMBRO");
      const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
      const a = identidad("MIEMBRO");
      e.mundo.agregarUsuario({ idUsuario: a.idUsuario });
      const s = await solicitar(e, a, perro.idPerro);
      e.avanzar(5000);
      const r = await crearConsumidor(e.dep)(registro(tipo, { idPerro: perro.idPerro, motivo: "prueba" }, { fecha: e.reloj.ahora.toISOString() }));
      assert.deepEqual(r.batchItemFailures, []);
      assert.equal(estados(e)[s], "rechazada");
      assert.equal(e.publicados.length, 0); // sin aviso
    }
  });

  it("es idempotente: repetir el mismo evento no cambia nada y deja el candado libre", async () => {
    const e = crearEntorno();
    const pub = identidad("MIEMBRO");
    const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
    const a = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: a.idUsuario });
    const s = await solicitar(e, a, perro.idPerro);
    const evento = registro("PerroAdoptado", { idPerro: perro.idPerro, motivo: "x" }, { fecha: new Date(e.reloj.ahora.getTime() + 1000).toISOString() });
    const consumidor = crearConsumidor(e.dep);
    await consumidor(evento);
    await consumidor(evento);
    assert.equal(estados(e)[s], "rechazada");
    assert.ok(e.items.has(`EVENT#${JSON.parse(JSON.parse(evento.Records[0].body).Message).idEvento}\u0000DONE`));
  });

  it("solo rechaza solicitudes anteriores al evento (un evento tardío no toca las nuevas)", async () => {
    const e = crearEntorno();
    const pub = identidad("MIEMBRO");
    const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
    const a = identidad("MIEMBRO");
    const b = identidad("MIEMBRO");
    for (const u of [a, b]) e.mundo.agregarUsuario({ idUsuario: u.idUsuario });
    const vieja = await solicitar(e, a, perro.idPerro);
    const fechaEvento = new Date(e.reloj.ahora.getTime() + 1000).toISOString();
    e.avanzar(60_000);
    const nueva = await solicitar(e, b, perro.idPerro); // el perro volvió a estar disponible
    await crearConsumidor(e.dep)(registro("PerroAdoptado", { idPerro: perro.idPerro, motivo: "x" }, { fecha: fechaEvento }));
    assert.equal(estados(e)[vieja], "rechazada");
    assert.equal(estados(e)[nueva], "pendiente");
  });

  it("la solicitud que entra entre aceptar y procesar PerroAdoptado queda rechazada (F4)", async () => {
    const e = crearEntorno();
    const pub = identidad("MIEMBRO");
    const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
    const a = identidad("MIEMBRO");
    const b = identidad("MIEMBRO");
    for (const u of [a, b]) e.mundo.agregarUsuario({ idUsuario: u.idUsuario });
    const s1 = await solicitar(e, a, perro.idPerro);
    await e.pedir(pub, "POST", `/adoptions/${s1}/accept`);
    e.avanzar(500);
    const tarde = await solicitar(e, b, perro.idPerro); // Dogs aún lo muestra disponible
    e.avanzar(500);
    await crearConsumidor(e.dep)(registro("PerroAdoptado", { idPerro: perro.idPerro, motivo: "adopción" }, { fecha: e.reloj.ahora.toISOString() }));
    assert.equal(estados(e)[s1], "aceptada");
    assert.equal(estados(e)[tarde], "rechazada");
  });
});

describe("CuentaEliminada", () => {
  it("rechaza las pendientes de la cuenta como solicitante y como publicador, no las ajenas", async () => {
    const e = crearEntorno();
    const baja = identidad("MIEMBRO");
    const otro = identidad("MIEMBRO");
    const tercero = identidad("MIEMBRO");
    for (const u of [baja, otro, tercero]) e.mundo.agregarUsuario({ idUsuario: u.idUsuario });
    const perroBaja = e.mundo.agregarPerro({ idPublicador: baja.idUsuario });
    const perroOtro = e.mundo.agregarPerro({ idPublicador: otro.idUsuario, nombre: "Rocky" });
    const perroOtro2 = e.mundo.agregarPerro({ idPublicador: otro.idUsuario, nombre: "Toby" });
    const comoPublicador = await solicitar(e, tercero, perroBaja.idPerro);
    const comoSolicitante = await solicitar(e, baja, perroOtro.idPerro);
    const ajena = await solicitar(e, tercero, perroOtro2.idPerro);
    const fecha = new Date(e.reloj.ahora.getTime() + 1000).toISOString();
    const evento = registro("CuentaEliminada", { idUsuario: baja.idUsuario, fechaCambio: fecha }, { fecha });
    const consumidor = crearConsumidor(e.dep);
    await consumidor(evento);
    await consumidor(evento); // repetido
    const est = estados(e);
    assert.equal(est[comoPublicador], "rechazada");
    assert.equal(est[comoSolicitante], "rechazada");
    assert.equal(est[ajena], "pendiente");
    assert.equal(e.publicados.length, 0);
  });

  it("ignora un evento más antiguo que el último aplicado a la cuenta", async () => {
    const e = crearEntorno();
    const baja = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: baja.idUsuario });
    const pub = identidad("MIEMBRO");
    const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
    const consumidor = crearConsumidor(e.dep);
    const reciente = new Date(e.reloj.ahora.getTime() + 10_000).toISOString();
    await consumidor(registro("CuentaEliminada", { idUsuario: baja.idUsuario, fechaCambio: reciente }, { fecha: reciente }));
    const s = await solicitar(e, baja, perro.idPerro);
    const antiguo = new Date(e.reloj.ahora.getTime() - 10_000).toISOString();
    await consumidor(registro("CuentaEliminada", { idUsuario: baja.idUsuario, fechaCambio: antiguo }, { fecha: antiguo }));
    assert.equal(estados(e)[s], "pendiente");
  });

  it("un evento con formato inválido se descarta sin reintentos", async () => {
    const e = crearEntorno();
    const r = await crearConsumidor(e.dep)(registro("PerroAdoptado", { idPerro: "no-uuid" }));
    assert.deepEqual(r.batchItemFailures, []);
  });
});

describe("SNS directo a Lambda", () => {
  it("el mismo consumidor procesa Records[].Sns y lanza si falla un manejador", async () => {
    const e = crearEntorno();
    const pub = identidad("MIEMBRO");
    const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
    const a = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: a.idUsuario });
    const s = await solicitar(e, a, perro.idPerro);
    e.avanzar(5000);
    const sqs = registro("PerroEliminado", { idPerro: perro.idPerro, motivo: "x" }, { fecha: e.reloj.ahora.toISOString() });
    const { Message, MessageAttributes } = JSON.parse(sqs.Records[0].body);
    const sns = { Records: [{ Sns: { MessageId: uuid(), Message, MessageAttributes } }] } as never;
    assert.equal(await crearConsumidor(e.dep)(sns), undefined);
    assert.equal(estados(e)[s], "rechazada");

    const sinCorreo = crearConsumidor({ ...e.dep, correo: undefined });
    const falla = registro("CorreoSolicitado", { plantilla: "verificacionAprobada", para: "a@example.com", datos: { tipo: "rescatista" } });
    const cuerpo = JSON.parse(falla.Records[0].body);
    await assert.rejects(sinCorreo({ Records: [{ Sns: { MessageId: uuid(), Message: cuerpo.Message, MessageAttributes: cuerpo.MessageAttributes } }] } as never));
  });
});
