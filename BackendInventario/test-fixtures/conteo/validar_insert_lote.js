// Valida el guardado del lote offline en bloques (conteoBatchService.js) y la
// espera del reintento (utils/unicoPorClave.js). Problema real (TGV, 8-dic-2026):
// un lote de 3600 unidades se guardaba fila por fila (un viaje a SQL Server por
// linea), tardaba mas de lo que el celular espera, el operador reintentaba y el
// reintento recibia "El identificador se esta procesando en otro hilo".
// No necesita BD: arma el SQL y los parametros con un request falso.
//
// Uso: node test-fixtures/conteo/validar_insert_lote.js  (desde BackendInventario/)
import { armarInsertLote, dividirEnBloques, FILAS_POR_INSERT } from '../../src/services/conteoBatchService.js';
import { horaConteoParaSql } from '../../src/services/conteoBatchService.js';
import { crearEjecutorUnico } from '../../src/utils/unicoPorClave.js';

let fallas = 0;
function check(etiqueta, real, esperado) {
  const ok = JSON.stringify(real) === JSON.stringify(esperado);
  if (!ok) { fallas++; console.log(`FALLA: ${etiqueta} -> ${JSON.stringify(real)} (esperado ${JSON.stringify(esperado)})`); } else { console.log(`OK: ${etiqueta}`); }
}

// --- dividirEnBloques ---
const numeros = (n) => Array.from({ length: n }, (_, i) => i);
const F = FILAS_POR_INSERT;
const bloques3600 = dividirEnBloques(numeros(3600), F);
check(`3600 lineas = ${Math.ceil(3600 / F)} viajes en vez de 3600`, bloques3600.length, Math.ceil(3600 / F));
check('3600 lineas: ningun bloque pasa el tamano maximo', bloques3600.every((b) => b.length <= F), true);
check(`${F + 1} lineas = un bloque lleno y uno de 1`, dividirEnBloques(numeros(F + 1), F).map((b) => b.length), [F, 1]);
check('1 linea = 1 bloque', dividirEnBloques(numeros(1), F).map((b) => b.length), [1]);
check('sin lineas = sin bloques', dividirEnBloques([], F), []);
check('no pierde ni repite lineas', dividirEnBloques(numeros(F * 2 + 1), F).flat(), numeros(F * 2 + 1));

// --- armarInsertLote ---
function requestFalso() {
  const params = [];
  const r = { input(nombre, tipo, valor) { params.push({ nombre, valor }); return r; } };
  return { r, params };
}
function linea(i) {
  return {
    fecha: '2026-12-08', codAlmacen: 'TGV', codArticulo: 1000 + i, color: 'NEG', talla: 'M', unidades: 1,
    horaConteo: '2026-12-08T12:54:11.517', zona: 'PISO DE VENTA', codUsuario: 7, sector: 1, codConcepto: 1,
  };
}

const bloque = Array.from({ length: FILAS_POR_INSERT }, (_, i) => linea(i));
const { r, params } = requestFalso();
const textoSql = armarInsertLote(r, bloque, 0);
const nombres = params.map((p) => p.nombre);

check('bloque lleno: 11 parametros por fila', params.length, 11 * FILAS_POR_INSERT);
check('bloque lleno + idEnvio no pasa el limite de 2100 parametros de SQL Server', params.length + 1 <= 2100, true);
check('nombres de parametros sin repetir', new Set(nombres).size, nombres.length);
check('una tupla VALUES por fila', (textoSql.match(/CONVERT\(DATETIME, @horaConteo\d+, 126\)/g) || []).length, FILAS_POR_INSERT);
check('hora igual que antes (sin pasar a UTC)', params.find((p) => p.nombre === 'horaConteo0').valor, horaConteoParaSql('2026-12-08T12:54:11.517', 0));
check('ultima fila usa sus propios parametros', textoSql.includes(`@horaConteo${FILAS_POR_INSERT - 1}, 126`) && textoSql.includes(`@codArticulo${FILAS_POR_INSERT - 1}`), true);

// Cada tupla trae 13 valores, igual que las 13 columnas del INSERT.
const columnas = textoSql.match(/CONTEOLIN\(([^)]*)\)/)[1].split(',').map((c) => c.trim());
const primeraTupla = textoSql.split('VALUES')[1].trim().split('\n')[0].replace(/CONVERT\([^)]*\)/, 'CONVERT').replace(/^\(|\),?$/g, '');
check('13 columnas', columnas.length, 13);
check('13 valores por fila (mismas columnas que antes)', primeraTupla.split(',').length, 13);
check('UNIDADESREALES usa el mismo valor que UNIDADES', columnas.indexOf('UNIDADESREALES') === 10 && primeraTupla.split(',')[10].trim() === primeraTupla.split(',')[5].trim(), true);
check('IDENVIO es el parametro compartido', primeraTupla.split(',')[columnas.indexOf('IDENVIO')].trim(), '@idEnvio');

// Zona larga se trunca a 50 como antes; zona vacia no rompe.
const largo = requestFalso();
armarInsertLote(largo.r, [{ ...linea(0), zona: 'Z'.repeat(80) }, { ...linea(1), zona: undefined }], 0);
check('zona se trunca a 50', largo.params.find((p) => p.nombre === 'zona0').valor.length, 50);
check('zona vacia queda como texto vacio', largo.params.find((p) => p.nombre === 'zona1').valor, '');

let lanzo = false;
try { armarInsertLote(requestFalso().r, [{ ...linea(0), horaConteo: 'no es una hora' }], 0); } catch { lanzo = true; }
check('hora invalida lanza error (el lote se revierte, no guarda basura)', lanzo, true);

// --- crearEjecutorUnico: el reintento espera al primero ---
const esperar = (ms) => new Promise((resolver) => setTimeout(resolver, ms));

{
  const unico = crearEjecutorUnico();
  let corridas = 0;
  const tarea = async () => { corridas++; await esperar(30); return { success: true, respuesta: 'OK' }; };
  const primero = unico.ejecutar('ENVIO-1', tarea);
  const reintento = unico.ejecutar('ENVIO-1', tarea); // misma "milesima": no se pueden cruzar
  check('reintento mientras el primero sigue: se marca en curso', unico.estaEnCurso('ENVIO-1'), true);
  const [a, b] = await Promise.all([primero, reintento]);
  check('la tarea corrio UNA sola vez', corridas, 1);
  check('el reintento recibe el mismo resultado (OK, no el error "otro hilo")', b, { success: true, respuesta: 'OK' });
  check('primero y reintento comparten resultado', a === b, true);
  check('al terminar ya no esta en curso', unico.estaEnCurso('ENVIO-1'), false);
  await unico.ejecutar('ENVIO-1', tarea);
  check('despues de terminar, una llamada nueva si corre', corridas, 2);
}
{
  const unico = crearEjecutorUnico();
  let corridas = 0;
  const falla = async () => { corridas++; await esperar(10); throw new Error('boom'); };
  const resultados = await Promise.allSettled([unico.ejecutar('X', falla), unico.ejecutar('X', falla)]);
  check('si el primero falla, el reintento recibe el mismo error', resultados.map((x) => x.status === 'rejected' && x.reason.message), ['boom', 'boom']);
  check('el error corrio una sola vez', corridas, 1);
  check('tras el error la clave queda libre para reintentar', unico.estaEnCurso('X'), false);
}
{
  const unico = crearEjecutorUnico();
  let corridas = 0;
  const tarea = async () => { corridas++; await esperar(20); };
  await Promise.all([unico.ejecutar('A', tarea), unico.ejecutar('B', tarea)]);
  check('envios distintos no se bloquean entre si', corridas, 2);
}

console.log(fallas ? `\n${fallas} falla(s)` : '\nTodo OK');
process.exit(fallas ? 1 : 0);
