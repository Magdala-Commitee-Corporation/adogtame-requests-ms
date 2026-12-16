import { handle } from "hono/aws-lambda";
import { createApp } from "../app.js";
import { dependenciasReales } from "./dependencias.js";

export const handler = handle(createApp(dependenciasReales()));
