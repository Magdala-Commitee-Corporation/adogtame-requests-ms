/**
 * Pruebas de contrato de Requests con Auth y Dogs (ADO-27), contra los esquemas de `@adogtame/shared/contracts`:
 * - Como **llamante**: todo lo que Requests envía a Auth y Dogs cumple el esquema de argumentos, y las respuestas
 *   simuladas que usan las pruebas cumplen el esquema de resultado (así el doble no se aparta del contrato).
 * - Como **servidor**: `rechazarPendientesDelPerro` y `existeSolicitudRefugioPendiente` cumplen su esquema.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contratos } from "@adogtame/shared/contracts";
import { crearInternal } from "../src/internal.js";
import { crearEntorno, identidad, uuid } from "./helpers.js";

type Op = { args: { parse: (v: unknown) => unknown }; resultado: { parse: (v: unknown) => unknown } };
const op = (servicio: "auth" | "dogs" | "requests", nombre: string) => (contratos[servicio] as unknown as Record<string, Op>)[nombre];

/** Entorno cuyos dobles de Auth y Dogs validan argumentos y resultados contra los contratos compartidos. */
const entornoConContratos = () => {
  const e = crearEntorno();
  const vistas: string[] = [];
  const validar = (servicio: "auth" | "dogs", real: { llamar: (...a: any[]) => Promise<any> }) => ({
    llamar: async (nombre: string, args: unknown, ctx?: unknown) => {
      const contrato = op(servicio, nombre);
      assert.ok(contrato, `${servicio}.${nombre} no existe en el contrato`);
      contrato.args.parse(args);
      const resultado = await real.llamar(nombre, args, ctx);
      contrato.resultado.parse(resultado);
      vistas.push(`${servicio}.${nombre}`);
      return resultado;
    },
  });
  // La app lee `dep.auth` y `dep.dogs` en cada petición: se reemplazan por los dobles con validación.
  e.dep.auth = validar("auth", e.mundo.auth) as never;
  e.dep.dogs = validar("dogs", e.mundo.dogs) as never;
  const mundo = e.mundo;
  return { ...e, mundo, vistas };
};

describe("contrato: Requests como llamante de Dogs y Auth", () => {
  it("solicitar y aceptar una adopción usa consultarPerros y obtenerContactoSolicitante con los contratos", async () => {
    const e = entornoConContratos();
    const pub = identidad("MIEMBRO");
    const sol = identidad("MIEMBRO");
    e.mundo.agregarUsuario({ idUsuario: pub.idUsuario, correo: "pub@example.com" });
    e.mundo.agregarUsuario({ idUsuario: sol.idUsuario, correo: "sol@example.com" });
    const perro = e.mundo.agregarPerro({ idPublicador: pub.idUsuario });
    const r = await e.pedir(sol, "POST", "/adoptions", { idPerro: perro.idPerro, confirmacion: true });
    assert.equal(r.estado, 201, JSON.stringify(r.cuerpo));
    const recibidas = await e.pedir(pub, "GET", "/adoptions/received");
    assert.equal(recibidas.estado, 200);
    assert.ok(e.vistas.includes("dogs.consultarPerros"));
    assert.ok(e.vistas.includes("auth.obtenerContactoSolicitante"));
  });

  it("aprobar un refugio usa existeCuentaConCorreo y crearCuentaRefugio con los contratos", async () => {
    const e = entornoConContratos();
    const admin = identidad("ADMINISTRADOR");
    const sol = await e.pedir(null, "POST", "/verifications/shelter", {
      nombreInstitucion: "Huellitas",
      correo: "huellitas@example.com",
      telefono: "0987654321",
      ubicacion: "Quito",
    });
    assert.equal(sol.estado, 201, JSON.stringify(sol.cuerpo));
    const ok = await e.pedir(admin, "POST", `/verifications/${sol.cuerpo.idSolicitud}/approve`);
    assert.equal(ok.estado, 204, JSON.stringify(ok.cuerpo));
    assert.ok(e.vistas.includes("auth.crearCuentaRefugio"));
  });

  it("un error de negocio de Auth al crear la cuenta (correo ya usado) llega como 409 y no deja la solicitud aprobada", async () => {
    const e = entornoConContratos();
    const admin = identidad("ADMINISTRADOR");
    const sol = await e.pedir(null, "POST", "/verifications/shelter", { nombreInstitucion: "Huellitas", correo: "x@example.com", telefono: "0987654321", ubicacion: "Quito" });
    e.mundo.cuentasConCorreo.add("x@example.com");
    const r = await e.pedir(admin, "POST", `/verifications/${sol.cuerpo.idSolicitud}/approve`);
    assert.equal(r.estado, 409);
    const cola = await e.pedir(admin, "GET", "/verifications");
    assert.ok(cola.cuerpo.some((s: any) => s.idSolicitud === sol.cuerpo.idSolicitud), "sigue pendiente");
  });

  it("si Dogs o Auth no están disponibles se responde DEPENDENCIA_NO_DISPONIBLE (502)", async () => {
    const e = entornoConContratos();
    const sol = identidad("MIEMBRO");
    e.mundo.caidos.add("dogs");
    const r = await e.pedir(sol, "POST", "/adoptions", { idPerro: uuid(), confirmacion: true });
    assert.equal(r.estado, 502);
    assert.equal(r.cuerpo.codigo, "DEPENDENCIA_NO_DISPONIBLE");
  });
});

describe("contrato: Requests como servidor", () => {
  it("existeSolicitudRefugioPendiente y rechazarPendientesDelPerro cumplen su esquema de resultado", async () => {
    const e = crearEntorno();
    const h = crearInternal(e.dep);
    await e.pedir(null, "POST", "/verifications/shelter", { nombreInstitucion: "Huellitas", correo: "h@example.com", telefono: "0987654321", ubicacion: "Quito" });
    for (const [nombre, args] of [
      ["existeSolicitudRefugioPendiente", { correo: "h@example.com" }],
      ["existeSolicitudRefugioPendiente", { correo: "otro@example.com" }],
      ["rechazarPendientesDelPerro", { idPerro: uuid() }],
    ] as const) {
      op("requests", nombre).args.parse(args);
      const r = (await h({ op: nombre, args, caller: "dogs", requestId: "r" } as never)) as any;
      assert.equal(r.ok, true, JSON.stringify(r));
      op("requests", nombre).resultado.parse(r.data);
    }
    const mal = (await h({ op: "existeSolicitudRefugioPendiente", args: { correo: "no-correo" }, caller: "auth", requestId: "r" } as never)) as any;
    assert.equal(mal.error.codigo, "VALIDACION");
  });
});
