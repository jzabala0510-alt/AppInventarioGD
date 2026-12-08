// Ejecuta una tarea asincrona una sola vez por clave a la vez: si llega otra
// llamada con la misma clave mientras la primera sigue en curso, no la ejecuta
// de nuevo -- espera y devuelve el resultado de la primera (o su error).
//
// La clave se registra de forma sincrona, antes de cualquier await: dos llamadas
// que lleguen "al mismo tiempo" no se pueden cruzar.
export function crearEjecutorUnico() {
  const enCurso = new Map();
  return {
    ejecutar(clave, tarea) {
      const previa = enCurso.get(clave);
      if (previa) return previa;

      let promesa;
      try {
        promesa = Promise.resolve(tarea());
      } catch (err) {
        promesa = Promise.reject(err);
      }
      promesa = promesa.finally(() => enCurso.delete(clave));
      enCurso.set(clave, promesa);
      return promesa;
    },
    estaEnCurso(clave) {
      return enCurso.has(clave);
    },
  };
}
