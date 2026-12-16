import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type Entorno, crearEntorno, identidad, uuid } from "./helpers.js";

/** Un publicador con un perro disponible y un adoptante con perfil en `Auth`. */
const escenario = () => {
  const e = crearEntorno();
  const publicador = identidad("MIEMBRO");
  const perro = e.mundo.agregarPerro({ idPublicador: publicador.idUsuario });
  const adoptante = identidad("MIEMBRO");
  e.mundo.agregarUsuario({ idUsuario: adoptante.idUsuario, nombre: "Ana Pérez", telefono: "0991234567" });
  return { e, publicador, perro, adoptante };
};
const solicitar = (e: Entorno, quien: ReturnType<typeof identidad>, idPerro: string) =>
  e.pedir(quien, "POST", "/adoptions", { idPerro, confirmacion: true });

describe("solicitar una adopción", () => {
  it("crea una solicitud pendiente con el mensaje, el publicador copiado y el candado", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const r = await solicitar(e, adoptante, perro.idPerro);
    assert.equal(r.estado, 201);
    assert.equal(r.cuerpo.estado, "pendiente");
    assert.equal(r.cuerpo.perro.nombre, "Luna");
    // RN-30: nombre, nombre del perro, teléfono vigente y enlace al perfil del adoptante.
    assert.match(r.cuerpo.mensaje, /Ana Pérez/);
    assert.match(r.cuerpo.mensaje, /Luna/);
    assert.match(r.cuerpo.mensaje, /0991234567/);
    assert.match(r.cuerpo.mensaje, new RegExp(`https://dev.adogtame.vieerr.xyz/usuarios/${adoptante.idUsuario}`));
    const guardada = e.items.get(`ADOPT#${r.cuerpo.idSolicitud}\u0000ADOPT`)!;
    assert.equal(guardada.idPublicador, publicador.idUsuario);
    assert.ok(e.items.has(`PENDING#${perro.idPerro}#${adoptante.idUsuario}\u0000LOCK`));
  });

  it("una sola pendiente por perro y adoptante; tras cancelar o rechazar puede volver a solicitar", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const primera = await solicitar(e, adoptante, perro.idPerro);
    const repetida = await solicitar(e, adoptante, perro.idPerro);
    assert.equal(repetida.estado, 409);
    assert.equal(repetida.cuerpo.codigo, "CONFLICTO");
    assert.match(repetida.cuerpo.mensaje, /Ya tienes una solicitud pendiente para este perro/);

    assert.equal((await e.pedir(adoptante, "POST", `/adoptions/${primera.cuerpo.idSolicitud}/cancel`)).estado, 204);
    const segunda = await solicitar(e, adoptante, perro.idPerro);
    assert.equal(segunda.estado, 201);
    assert.equal((await e.pedir(publicador, "POST", `/adoptions/${segunda.cuerpo.idSolicitud}/reject`)).estado, 204);
    assert.equal((await solicitar(e, adoptante, perro.idPerro)).estado, 201);
  });

  it("dos solicitudes simultáneas del mismo adoptante: solo una se crea", async () => {
    const { e, perro, adoptante } = escenario();
    const r = await Promise.all([solicitar(e, adoptante, perro.idPerro), solicitar(e, adoptante, perro.idPerro)]);
    assert.deepEqual(r.map((x) => x.estado).sort(), [201, 409]);
  });

  it("varios adoptantes pueden tener pendiente el mismo perro, y uno varios perros", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const otro = identidad("RESCATISTA");
    e.mundo.agregarUsuario({ idUsuario: otro.idUsuario });
    const perro2 = e.mundo.agregarPerro({ idPublicador: publicador.idUsuario, nombre: "Rocky" });
    assert.equal((await solicitar(e, adoptante, perro.idPerro)).estado, 201);
    assert.equal((await solicitar(e, otro, perro.idPerro)).estado, 201);
    assert.equal((await solicitar(e, adoptante, perro2.idPerro)).estado, 201);
  });

  it("el refugio no puede solicitar adopciones; el visitante necesita sesión", async () => {
    const { e, perro } = escenario();
    const refugio = identidad("REFUGIO");
    const r = await solicitar(e, refugio, perro.idPerro);
    assert.equal(r.estado, 403);
    assert.equal(r.cuerpo.codigo, "SIN_PERMISO");
    assert.equal((await e.pedir(null, "POST", "/adoptions", { idPerro: perro.idPerro, confirmacion: true })).estado, 401);
  });

  it("rechaza un perro propio, adoptado, inexistente o de un publicador dado de baja", async () => {
    const { e, perro, publicador, adoptante } = escenario();
    assert.equal((await solicitar(e, publicador, perro.idPerro)).estado, 403);
    const adoptado = e.mundo.agregarPerro({ idPublicador: publicador.idUsuario, estado: "adoptado" });
    const r = await solicitar(e, adoptante, adoptado.idPerro);
    assert.equal(r.estado, 409);
    assert.match(r.cuerpo.mensaje, /ya fue adoptado/);
    assert.equal((await solicitar(e, adoptante, uuid())).estado, 404);
    const deBaja = e.mundo.agregarPerro({ idPublicador: uuid(), publicadorEliminado: true });
    assert.equal((await solicitar(e, adoptante, deBaja.idPerro)).estado, 404);
  });

  it("exige la confirmación y un idPerro válido", async () => {
    const { e, perro, adoptante } = escenario();
    assert.equal((await e.pedir(adoptante, "POST", "/adoptions", { idPerro: perro.idPerro })).estado, 400);
    assert.equal((await e.pedir(adoptante, "POST", "/adoptions", { idPerro: "x", confirmacion: true })).estado, 400);
  });

  it("si Dogs o Auth no responden, DEPENDENCIA_NO_DISPONIBLE y no se crea nada", async () => {
    const { e, perro, adoptante } = escenario();
    e.mundo.caidos.add("dogs");
    const a = await solicitar(e, adoptante, perro.idPerro);
    assert.equal(a.estado, 502);
    assert.equal(a.cuerpo.codigo, "DEPENDENCIA_NO_DISPONIBLE");
    e.mundo.caidos.delete("dogs");
    e.mundo.caidos.add("auth");
    assert.equal((await solicitar(e, adoptante, perro.idPerro)).estado, 502);
    assert.equal([...e.items.keys()].filter((k) => k.startsWith("ADOPT#")).length, 0);
  });
});

describe("cancelar, aceptar y rechazar", () => {
  it("solo el adoptante cancela y solo si está pendiente", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const s = (await solicitar(e, adoptante, perro.idPerro)).cuerpo.idSolicitud;
    assert.equal((await e.pedir(publicador, "POST", `/adoptions/${s}/cancel`)).estado, 403);
    assert.equal((await e.pedir(adoptante, "POST", `/adoptions/${s}/cancel`)).estado, 204);
    const otra = await e.pedir(adoptante, "POST", `/adoptions/${s}/cancel`);
    assert.equal(otra.estado, 409);
    assert.match(otra.cuerpo.mensaje, /ya no está pendiente y no puede cancelarse/);
    assert.equal((await e.pedir(adoptante, "POST", `/adoptions/${uuid()}/cancel`)).estado, 404);
    assert.equal((await e.pedir(adoptante, "POST", `/adoptions/no-es-uuid/cancel`)).estado, 404);
  });

  it("solo el publicador del perro resuelve, y solo lo pendiente", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const admin = identidad("ADMINISTRADOR");
    const s = (await solicitar(e, adoptante, perro.idPerro)).cuerpo.idSolicitud;
    for (const intruso of [adoptante, admin, identidad("MIEMBRO")]) {
      assert.equal((await e.pedir(intruso, "POST", `/adoptions/${s}/accept`)).estado, 403);
      assert.equal((await e.pedir(intruso, "POST", `/adoptions/${s}/reject`)).estado, 403);
    }
    assert.equal((await e.pedir(publicador, "POST", `/adoptions/${s}/reject`)).estado, 204);
    for (const accion of ["accept", "reject"]) {
      const r = await e.pedir(publicador, "POST", `/adoptions/${s}/${accion}`);
      assert.equal(r.estado, 409);
      assert.match(r.cuerpo.mensaje, /ya no está pendiente/);
    }
    // Rechazar no publica ningún evento (RN-33) ni toca otras solicitudes.
    assert.equal(e.publicados.length, 0);
  });

  it("rechazar cambia solo esa solicitud", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const otro = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: otro.idUsuario });
    const a = (await solicitar(e, adoptante, perro.idPerro)).cuerpo.idSolicitud;
    const b = (await solicitar(e, otro, perro.idPerro)).cuerpo.idSolicitud;
    await e.pedir(publicador, "POST", `/adoptions/${a}/reject`);
    const lista = (await e.pedir(publicador, "GET", "/adoptions/received")).cuerpo;
    assert.equal(lista.find((x: any) => x.idSolicitud === a).estado, "rechazada");
    assert.equal(lista.find((x: any) => x.idSolicitud === b).estado, "pendiente");
  });

  it("aceptar rechaza las demás pendientes del perro y guarda AdopcionAceptada (F4)", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const otros = [identidad("MIEMBRO"), identidad("RESCATISTA")];
    for (const o of otros) e.mundo.agregarUsuario({ idUsuario: o.idUsuario });
    const ids = [(await solicitar(e, adoptante, perro.idPerro)).cuerpo.idSolicitud];
    for (const o of otros) ids.push((await solicitar(e, o, perro.idPerro)).cuerpo.idSolicitud);
    // Una pendiente de otro perro no se toca.
    const perro2 = e.mundo.agregarPerro({ idPublicador: publicador.idUsuario, nombre: "Rocky" });
    const ajena = (await solicitar(e, adoptante, perro2.idPerro)).cuerpo.idSolicitud;

    assert.equal((await e.pedir(publicador, "POST", `/adoptions/${ids[0]}/accept`)).estado, 204);

    const recibidas = (await e.pedir(publicador, "GET", "/adoptions/received")).cuerpo;
    const estado = (id: string) => recibidas.find((x: any) => x.idSolicitud === id).estado;
    assert.equal(estado(ids[0]), "aceptada");
    assert.equal(estado(ids[1]), "rechazada");
    assert.equal(estado(ids[2]), "rechazada");
    assert.equal(estado(ajena), "pendiente");
    // El evento salió en la misma transacción y se publicó después de la petición.
    assert.equal(e.publicados.length, 1);
    assert.equal(e.publicados[0].tipo, "AdopcionAceptada");
    assert.deepEqual(e.publicados[0].datos, { idSolicitud: ids[0], idPerro: perro.idPerro });
    // Los candados se liberaron: pueden volver a solicitar tras el rechazo.
    assert.ok(!e.items.has(`PENDING#${perro.idPerro}#${otros[0].idUsuario}\u0000LOCK`));
    assert.ok(e.items.has(`PENDING#${perro2.idPerro}#${adoptante.idUsuario}\u0000LOCK`));
  });

  it("dos aceptaciones simultáneas de solicitudes del mismo perro: solo una gana", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const otro = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: otro.idUsuario });
    const a = (await solicitar(e, adoptante, perro.idPerro)).cuerpo.idSolicitud;
    const b = (await solicitar(e, otro, perro.idPerro)).cuerpo.idSolicitud;
    const r = await Promise.all([
      e.pedir(publicador, "POST", `/adoptions/${a}/accept`),
      e.pedir(publicador, "POST", `/adoptions/${b}/accept`),
    ]);
    assert.deepEqual(r.map((x) => x.estado).sort(), [204, 409]);
    assert.equal(e.publicados.filter((x) => x.tipo === "AdopcionAceptada").length, 1);
  });

  it("si hay más pendientes de las que caben en una transacción, también quedan rechazadas", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const ids: string[] = [(await solicitar(e, adoptante, perro.idPerro)).cuerpo.idSolicitud];
    for (let i = 0; i < 55; i++) {
      const o = identidad("MIEMBRO");
      e.mundo.agregarUsuario({ idUsuario: o.idUsuario });
      ids.push((await solicitar(e, o, perro.idPerro)).cuerpo.idSolicitud);
    }
    assert.equal((await e.pedir(publicador, "POST", `/adoptions/${ids[0]}/accept`)).estado, 204);
    const pendientes = [...e.items.values()].filter((i) => i.sk === "ADOPT" && i.estado === "pendiente");
    assert.equal(pendientes.length, 0);
  });
});

describe("listas", () => {
  it("el historial del adoptante trae el perro; uno eliminado se muestra sin enlace (RN-34)", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const perro2 = e.mundo.agregarPerro({ idPublicador: publicador.idUsuario, nombre: "Rocky" });
    await solicitar(e, adoptante, perro.idPerro);
    e.avanzar(1000);
    await solicitar(e, adoptante, perro2.idPerro);
    e.mundo.perros.delete(perro2.idPerro); // Dogs ya no lo devuelve
    const r = await e.pedir(adoptante, "GET", "/adoptions/mine");
    assert.equal(r.estado, 200);
    assert.deepEqual(r.cuerpo.map((x: any) => x.perro.nombre), ["Rocky", "Luna"]); // más reciente primero
    assert.equal(r.cuerpo[0].perro.eliminado, true);
    assert.equal(r.cuerpo[1].perro.eliminado, false);
    assert.equal(r.cuerpo[1].perro.fotoPrincipal, "perros/luna.jpg");
    assert.equal(r.cuerpo[0].solicitante, undefined);
    assert.equal((await e.pedir(null, "GET", "/adoptions/mine")).estado, 401);
  });

  it("las recibidas traen el solicitante (lote a Auth) y el perro (lote a Dogs)", async () => {
    const { e, perro, adoptante, publicador } = escenario();
    const otro = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: otro.idUsuario, nombre: "Luis Mora", telefono: "0987654321", correo: "luis@example.com" });
    await solicitar(e, adoptante, perro.idPerro);
    await solicitar(e, otro, perro.idPerro);
    const antes = e.mundo.llamadas.length;
    const r = await e.pedir(publicador, "GET", "/adoptions/received");
    assert.equal(r.estado, 200);
    assert.equal(r.cuerpo.length, 2);
    const luis = r.cuerpo.find((x: any) => x.solicitante.idUsuario === otro.idUsuario);
    assert.deepEqual(
      { nombre: luis.solicitante.nombre, telefono: luis.solicitante.telefono, correo: luis.solicitante.correo },
      { nombre: "Luis Mora", telefono: "0987654321", correo: "luis@example.com" },
    );
    assert.equal(luis.perro.nombre, "Luna");
    // Una llamada en lote a cada servicio, no una por solicitud.
    assert.equal(e.mundo.llamadas.length - antes, 2);
    // Quien no publicó nada ve una lista vacía.
    assert.deepEqual((await e.pedir(adoptante, "GET", "/adoptions/received")).cuerpo, []);
  });
});

describe("operaciones internas y eventos", () => {
  it("rechazarPendientesDelPerro es idempotente y no avisa", async () => {
    const { e, perro, adoptante } = escenario();
    await solicitar(e, adoptante, perro.idPerro);
    const { operacionesRequests } = await import("../src/internal.js");
    const ops = operacionesRequests(e.dep);
    const ctx = { caller: "dogs" as const, requestId: "t" };
    assert.deepEqual(await ops.rechazarPendientesDelPerro({ idPerro: perro.idPerro }, ctx), { rechazadas: 1 });
    assert.deepEqual(await ops.rechazarPendientesDelPerro({ idPerro: perro.idPerro }, ctx), { rechazadas: 0 });
    assert.equal(e.publicados.length, 0);
    assert.equal((await solicitar(e, adoptante, perro.idPerro)).estado, 201); // el candado se liberó
  });

  it("el manejador interno valida al llamante y los argumentos", async () => {
    const { e } = escenario();
    const { crearInternal } = await import("../src/internal.js");
    const manejador = crearInternal(e.dep);
    const mala = await manejador({ op: "rechazarPendientesDelPerro", args: { idPerro: "x" }, caller: "dogs", requestId: "1" });
    assert.equal(mala.ok, false);
    const ajeno = await manejador({ op: "rechazarPendientesDelPerro", args: { idPerro: uuid() }, caller: "web" as never, requestId: "1" });
    assert.equal(ajeno.ok, false);
    const bien = await manejador({ op: "rechazarPendientesDelPerro", args: { idPerro: uuid() }, caller: "dogs", requestId: "1" });
    assert.deepEqual(bien, { ok: true, data: { rechazadas: 0 } });
  });
});
