/**
 * Entry point del API (Dockerfile y `npm run serve`). Sin lógica ni
 * condicionales a propósito: todo lo testeable vive en `arrancar()`
 * (server.ts), y este archivo se cubre importándolo con server mockeado.
 */
import { arrancar } from "./server";

void arrancar();
