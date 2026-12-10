/**
 * Express 4 no captura promesas rechazadas en los handlers: un error de base
 * de datos no controlado acabaría como unhandledRejection y tumba el proceso.
 * Este envoltorio reenvía cualquier rechazo al middleware de errores.
 */
export function asyncH(fn) {
    return (req, res, next) => {
        Promise.resolve(fn(req, res, next)).catch(next);
    };
}
