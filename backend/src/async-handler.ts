import { NextFunction, Request, RequestHandler, Response } from "express";

/**
 * Express 4 no captura promesas rechazadas en los handlers: un error de base
 * de datos no controlado acabaría como unhandledRejection y tumba el proceso.
 * Este envoltorio reenvía cualquier rechazo al middleware de errores.
 */
export function asyncH(fn: RequestHandler): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}
