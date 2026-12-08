import zlib from 'node:zlib';
import { getPool, sql } from '../db/pool.js';
import { log } from '../utils/logger.js';
import { stockEntero } from '../utils/format.js';
import { crearEjecutorUnico } from '../utils/unicoPorClave.js';

// Ajuste de reloj del lote offline, usado por procesarBatch() mas abajo: el
// original ataba esta correccion a "fecha" -- la hora que el propio
// dispositivo dice que es AHORA al momento de armar el envio -- y la
// aplicaba entera, sin limite, a TODAS las lineas del lote.
//
// Problema real (reportado y CONFIRMADO con datos reales 21-sep-2026): un
// dispositivo puede quedar offline en el piso de venta despues de terminar
// de escanear, y tardar minutos u horas en reintentar hasta que el envio de
// verdad llega al servidor (mala señal, reintentos de red) -- con el reloj
// del celular perfectamente bien puesto. En ese caso "fecha" ya quedo vieja
// para cuando el servidor la recibe, y la "correccion" adelanta TODO el
// lote por ese retraso de red completo (puede ser horas), empujando
// HORACONTEO mas alla de ventas reales que pasaron mientras tanto.
// Confirmado contra rip.CONTEOLIN/rip.CONTEO_ENVIOS reales: HORACONTEO (ya
// "corregida") quedaba HORAS DESPUES de HORAPROCESADO del propio lote que
// la origino -- algo imposible (no se puede contar un articulo despues de
// que ese mismo envio ya se cerro) -- y esas ventas terminaban contando
// como "Vendidas" pese a haber ocurrido despues de contar el articulo.
// Anclar la correccion al escaneo mas reciente del lote en vez de a "fecha"
// no alcanza para resolver esto -- el retraso de red afecta a ambos por
// igual.
//
// La proteccion real: un desfase de reloj LEGITIMO (celular con la hora mal
// puesta) es tipicamente de minutos, no de horas. Si la correccion
// calculada supera ese margen, es mucho mas probable que sea retraso de red
// que reloj mal puesto -- en ese caso es mas seguro NO ajustar nada
// (confiar en HORACONTEO tal cual lo reporto el dispositivo, igual que ya
// hace el escaneo individual en vivo) que aplicar una correccion salvaje
// que puede corromper el lote entero.
export const LIMITE_AJUSTE_RELOJ_SEGUNDOS = 10 * 60; // 10 minutos

export function calcularAjusteReloj(fecha, ahoraMs = Date.now(), limiteSegundos = LIMITE_AJUSTE_RELOJ_SEGUNDOS) {
  const segundosCrudo = Math.floor((ahoraMs - new Date(fecha).getTime()) / 1000);
  return Number.isFinite(segundosCrudo) && Math.abs(segundosCrudo) <= limiteSegundos ? segundosCrudo : 0;
}

// Hora del escaneo lista para guardar en HORACONTEO, como texto
// 'YYYY-MM-DDTHH:mm:ss.SSS' (estilo 126 de CONVERT) en hora local de pared.
//
// Bug real (confirmado 15-oct-2026 contra rip.CONTEOLIN/rip.CONTEO_ENVIOS):
// el celular manda la hora local SIN zona (LocalDateTime.now().toString(),
// ej. "2026-07-22T14:54:11.517"). Antes se hacia new Date(...) y se pasaba
// como sql.DateTime -- mssql (useUTC=true por defecto) la escribia en UTC,
// asi que en la BD quedaba 4 horas adelantada respecto a Venezuela, y
// APP_CONTEO_GETCONTEO contaba como "Vendidas" ventas de las 4 horas
// siguientes al conteo. Las lineas en vivo (GETDATE()) nunca tuvieron el
// problema. NO se arregla con useUTC=false global: eso corre un dia las
// fechas que llegan como 'YYYY-MM-DD' (sql.Date), probado.
//
// La suma del ajuste de reloj se hace con Date.UTC/getUTC* para que la zona
// horaria del servidor nunca entre en la cuenta.
export function horaConteoParaSql(valor, segundosAjuste = 0) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?$/.exec(String(valor ?? '').trim());
  let ms;
  if (m) {
    const [, anio, mes, dia, hora, minuto, segundo = '0', fraccion = '0'] = m;
    ms = Date.UTC(+anio, +mes - 1, +dia, +hora, +minuto, +segundo, parseInt(fraccion.padEnd(3, '0').slice(0, 3), 10));
  } else {
    // Formato inesperado con zona explicita (ej. "...Z" o "-04:00"): es un
    // instante absoluto, se expresa en la hora local de este servidor.
    const t = new Date(valor).getTime();
    if (!Number.isFinite(t)) throw new Error(`Hora de conteo invalida: ${valor}`);
    ms = t - new Date(t).getTimezoneOffset() * 60000;
  }
  return new Date(ms + segundosAjuste * 1000).toISOString().slice(0, 23);
}

// Reconstruccion de mejor esfuerzo: el mapeo de resultset de
// Articulo.buscarCodigo() se perdio en la descompilacion (JD-GUI no reconstruyo
// esa seccion del bytecode). Las columnas de salida del SP si estan confirmadas
// (ver rip.APP_CONTEO_BUSCAR_ARTICULO), este mapeo a campos de "Articulo" es
// una inferencia razonable, no una transcripcion literal.
async function buscarArticuloPorCodigo({ codigo, codAlmacen, codArticulo = -1, color = '', talla = '' }) {
  const pool = await getPool();
  const result = await pool.request()
    .input('codigo', sql.NVarChar(50), codigo)
    .input('codAlmacen', sql.NVarChar(3), codAlmacen)
    .input('codArticulo', sql.Int, codArticulo)
    .input('color', sql.NVarChar(10), color)
    .input('talla', sql.NVarChar(10), talla)
    .execute('rip.APP_CONTEO_BUSCAR_ARTICULO');

  return result.recordset.map((r) => ({
    codArticulo: r.CODARTICULO,
    referencia: r.REFPROVEEDOR,
    descripcion: r.DESCRIPCION,
    color: r.COLOR,
    talla: r.TALLA,
    codBarras: r.CODBARRAS,
    codBarras2: r.CODBARRAS2,
    codBarras3: r.CODBARRAS3,
    usaStock: r.USASTOCKS === 'T',
    kit: r.ESKIT === 'T',
    codMarca: r.MARCA,
    seccion: r.SECCION,
    stockRepo: stockEntero(r.STOCK),
  }));
}

async function agregarLineaConteo({ fecha, codAlmacen, codArticulo, color, talla, unidades, zona, sector, codUsuario, codConcepto }) {
  const pool = await getPool();

  await pool.request()
    .input('fecha', sql.Date, fecha)
    .input('codAlmacen', sql.NVarChar(3), codAlmacen)
    .input('codArticulo', sql.Int, codArticulo)
    .input('color', sql.NVarChar(10), color)
    .input('talla', sql.NVarChar(10), talla)
    .input('unidades', sql.Float, unidades)
    .input('zona', sql.NVarChar(50), (zona || '').trim().toUpperCase())
    .input('sector', sql.Int, sector)
    .input('codUsuario', sql.Int, codUsuario)
    .input('codConcepto', sql.Int, codConcepto)
    .query(`
      INSERT INTO rip.CONTEOLIN(FECHA, CODALMACEN, CODARTICULO, COLOR, TALLA, UNIDADES, HORACONTEO, ZONA, SECTOR, CODUSUARIO, CODCONCEPTO)
      SELECT @fecha, @codAlmacen, @codArticulo, @color, @talla, @unidades, GETDATE(), SUBSTRING(@zona,1,50), @sector, @codUsuario, @codConcepto
    `);

  // Si el articulo maneja tallas via "@" (talla unica), crea tambien el registro
  // en 0 unidades para las demas combinaciones color/talla reales del articulo,
  // igual que ConteoLin.agregar() en el original.
  await pool.request()
    .input('fecha', sql.Date, fecha)
    .input('codAlmacen', sql.NVarChar(3), codAlmacen)
    .input('codArticulo', sql.Int, codArticulo)
    .query(`
      ;WITH CTE_CONTEO AS(
        SELECT CL.CODARTICULO, MIN(CL.HORACONTEO) HORACONTEO
        FROM rip.CONTEOLIN CL WITH(NOLOCK)
        WHERE CL.FECHA=@fecha AND CL.CODALMACEN=@codAlmacen
        GROUP BY CL.CODARTICULO, CL.COLOR, CL.TALLA
      )
      INSERT INTO rip.CONTEOLIN (FECHA, CODALMACEN, CODARTICULO, COLOR, TALLA, UNIDADES, HORACONTEO)
      SELECT @fecha, @codAlmacen, AL.CODARTICULO, AL.COLOR, AL.TALLA, 0, C.HORACONTEO
      FROM ARTICULOSLIN AL WITH(NOLOCK)
      INNER JOIN CTE_CONTEO C ON AL.CODARTICULO=C.CODARTICULO
      WHERE AL.CODARTICULO=@codArticulo AND (AL.TALLA='@')
    `);
}

export async function agregarArticulo(conteoJson) {
  const {
    fecha, codAlmacen, codigo, unidades, zona, sector = 1, codUsuario, codConcepto = 1,
    codArticulo = -1, color = '', talla = '',
  } = conteoJson;

  const candidatos = await buscarArticuloPorCodigo({ codigo, codAlmacen, codArticulo, color, talla });

  if (candidatos.length === 0) {
    return { idRespuesta: 0, respuesta: `El ${codigo} no existe.` };
  }
  if (candidatos.length > 1) {
    return { idRespuesta: 2, respuesta: JSON.stringify(candidatos) };
  }

  const articulo = candidatos[0];

  if (articulo.kit) {
    // Bug confirmado y preservado a proposito (ver memoria de migracion): en el
    // original, contar un articulo "kit" nunca hace nada -- el codigo Java tiene
    // un Stream.map() sin operacion terminal, asi que ningun componente del kit
    // se agrega a rip.CONTEOLIN. No se puede validar un fix sin datos reales de
    // kits ni la app movil para probarlo, asi que se deja igual.
    return { idRespuesta: undefined, respuesta: undefined };
  }

  await agregarLineaConteo({
    fecha, codAlmacen, codArticulo: articulo.codArticulo, color: articulo.color, talla: articulo.talla,
    unidades, zona, sector, codUsuario, codConcepto,
  });

  // El original sobreescribe "respuesta" con el JSON del articulo resuelto
  // (no con el mensaje "agregado satisfactoriamente") cuando el agregado fue
  // exitoso -- se replica ese contrato tal cual.
  return { idRespuesta: 1, respuesta: JSON.stringify(articulo) };
}

// --- Sincronizacion de conteo offline por lotes ---
//
// NOTA sobre PREPROCESADO: el SQL dinamico original, tal como quedo en el
// codigo fuente decompilado, parece invertido (PREPROCESADO=0 -> "se esta
// procesando en otro hilo"). Jose confirmo (2026-07-17) implementar la logica
// que tiene sentido: PREPROCESADO=0 significa libre para procesar, =1
// significa que otro hilo ya lo esta procesando (lock optimista real).
//
// La marca se toma con un solo UPDATE condicionado (dos envios simultaneos con
// el mismo ID no pueden tomarla los dos) y se libera ante cualquier fallo. Si
// el proceso muere en medio (reinicio del servicio, corte de SQL), la marca
// queda colgada y el celular recibiria este error en cada reintento: por eso
// liberarEnviosColgados() se ejecuta al arrancar. Aun si dos procesaran a la
// vez, el UPDATE final (WHERE PROCESADO=0) deja pasar solo a uno.
//
// Si el celular reintenta el MISMO envio mientras el primer intento de este
// mismo proceso sigue guardando (conteos grandes: el celular se cansa de
// esperar y reintenta), el reintento no recibe el error "otro hilo": espera y
// devuelve el resultado del primero. La marca de la BD sigue protegiendo el
// caso de dos procesos distintos.

// Envios que este proceso esta procesando ahora (por ID): sirve para esperar al
// primer intento si llega un reintento, y la liberacion al arrancar no los toca.
const enviosEnProceso = crearEjecutorUnico();

function procesarBatch(datos) {
  return enviosEnProceso.ejecutar(String(datos.idEnvio).toUpperCase(), () => procesarBatchUnico(datos));
}

async function procesarBatchUnico({ idEnvio, fecha, codUsuario, codConteo, unidadesEsperadas, lineas }) {
  const acumulado = lineas.reduce((sum, l) => sum + Number(l.unidades), 0);
  if (Math.abs(acumulado - Number(unidadesEsperadas)) > 0.1) {
    return {
      success: false,
      respuesta: `Existe una diferencia entre las unidades esperadas (${unidadesEsperadas}) y las recibidas (${acumulado})`,
    };
  }

  const pool = await getPool();

  const envioResult = await pool.request()
    .input('idEnvio', sql.UniqueIdentifier, idEnvio)
    .query('SELECT PROCESADO, PREPROCESADO, HORAPROCESADO FROM rip.CONTEO_ENVIOS WHERE ID=@idEnvio');

  if (envioResult.recordset.length === 0) {
    return { success: false, respuesta: 'El identificador suministrado no es válido.' };
  }
  const envio = envioResult.recordset[0];

  if (envio.PROCESADO) {
    const hora = envio.HORAPROCESADO ? new Date(envio.HORAPROCESADO).toLocaleString('es-VE') : '';
    return { success: true, respuesta: `El identificador suministrado fue procesado el ${hora}.` };
  }
  const ocupado = { success: false, respuesta: 'El identificador se está procesando en otro hilo de ejecución.' };
  if (envio.PREPROCESADO) return ocupado;

  // Lock optimista: marcar preprocesado ANTES de insertar, en un solo UPDATE
  // condicionado, para que un segundo intento concurrente lo encuentre tomado.
  const marca = await pool.request()
    .input('idEnvio', sql.UniqueIdentifier, idEnvio)
    .query('UPDATE rip.CONTEO_ENVIOS SET PREPROCESADO=1 WHERE ID=@idEnvio AND ISNULL(PREPROCESADO,0)=0 AND ISNULL(PROCESADO,0)=0');
  if (marca.rowsAffected[0] === 0) return ocupado;

  return insertarLote(pool, { idEnvio, fecha, codUsuario, codConteo, acumulado, lineas });
}

// El lote se guarda en bloques de varias filas por INSERT en vez de una fila por
// viaje a SQL Server: un conteo de 3600 lineas eran 3600 viajes, mas de lo que el
// celular espera -- reintentaba y chocaba con el primer intento. Con 25 filas por
// INSERT son 146 viajes.
// El tamano NO es "cuanto mas grande, mejor": SQL Server admite 2100 parametros
// por consulta (cada fila usa 11 propios mas el idEnvio compartido), pero el costo
// de cada INSERT crece mas rapido que su numero de filas. Medido con el driver
// real (3640 lineas, SQL Server local, todo revertido): bloques de 150 = 4,0 s, de
// 50 = 1,6 s, de 25 = 1,0 s, de 10 = 0,8 s; fila por fila = 1,6 s. 25 deja pocos
// viajes (lo que pesa si el SQL esta en otra maquina o red) sin encarecer cada
// INSERT. Es SQL estandar, sirve en cualquier version (no depende de OPENJSON).
export const FILAS_POR_INSERT = 25;

export function dividirEnBloques(items, tamano) {
  const bloques = [];
  for (let i = 0; i < items.length; i += tamano) bloques.push(items.slice(i, i + tamano));
  return bloques;
}

// Agrega al request los parametros de cada fila del bloque (@campo0, @campo1...)
// y devuelve el INSERT multi-fila. Mismas columnas, tipos y conversion de hora
// que cuando se insertaba fila por fila.
export function armarInsertLote(request, bloque, segundos) {
  const filas = bloque.map((linea, k) => {
    const horaAjustada = horaConteoParaSql(linea.horaConteo, segundos);
    request
      .input(`fecha${k}`, sql.Date, linea.fecha)
      .input(`codAlmacen${k}`, sql.NVarChar(3), linea.codAlmacen)
      .input(`codArticulo${k}`, sql.Int, linea.codArticulo)
      .input(`color${k}`, sql.NVarChar(10), linea.color)
      .input(`talla${k}`, sql.NVarChar(10), linea.talla)
      .input(`unidades${k}`, sql.Float, linea.unidades)
      .input(`horaConteo${k}`, sql.VarChar(23), horaAjustada)
      .input(`zona${k}`, sql.NVarChar(50), String(linea.zona || '').substring(0, 50))
      .input(`codUsuario${k}`, sql.Int, linea.codUsuario)
      .input(`sector${k}`, sql.Int, linea.sector)
      .input(`codConcepto${k}`, sql.Int, linea.codConcepto);
    return `(@fecha${k}, @codAlmacen${k}, @codArticulo${k}, @color${k}, @talla${k}, @unidades${k}, CONVERT(DATETIME, @horaConteo${k}, 126), @zona${k}, @codUsuario${k}, @sector${k}, @unidades${k}, @idEnvio, @codConcepto${k})`;
  });
  return `INSERT INTO rip.CONTEOLIN(FECHA, CODALMACEN, CODARTICULO, COLOR, TALLA, UNIDADES, HORACONTEO, ZONA, CODUSUARIO, SECTOR, UNIDADESREALES, IDENVIO, CODCONCEPTO)
VALUES ${filas.join(',\n       ')}`;
}

async function insertarLote(pool, { idEnvio, fecha, codUsuario, codConteo, acumulado, lineas }) {
  // Ajuste de reloj del lote (ver detalle junto a calcularAjusteReloj, mas
  // arriba en este archivo).
  const segundos = calcularAjusteReloj(fecha);

  const transaction = new sql.Transaction(pool);
  let iniciada = false;
  try {
    await transaction.begin();
    iniciada = true;
    for (const bloque of dividirEnBloques(lineas, FILAS_POR_INSERT)) {
      const request = new sql.Request(transaction).input('idEnvio', sql.UniqueIdentifier, idEnvio);
      await request.query(armarInsertLote(request, bloque, segundos));
    }

    const updateResult = await new sql.Request(transaction)
      .input('idEnvio', sql.UniqueIdentifier, idEnvio)
      .input('codUsuario', sql.Int, Number(codUsuario))
      .input('codConteo', sql.Int, Number(codConteo))
      .input('unidades', sql.Float, acumulado)
      .query(`
        UPDATE rip.CONTEO_ENVIOS
        SET PROCESADO=1, HORAPROCESADO=GETDATE(), CODUSUARIO=@codUsuario, IDCONTEO=@codConteo, UNIDADES=@unidades
        WHERE ID=@idEnvio AND ISNULL(PROCESADO,0)=0
      `);

    if (updateResult.rowsAffected[0] === 0) {
      throw new Error('EL CONTEO HA SIDO CARGADO EN UN HILO PREVIO');
    }

    await transaction.commit();
    return { success: true, respuesta: 'OK' };
  } catch (err) {
    // El rollback puede fallar si la conexion se corto o SQL ya aborto la
    // transaccion; aun asi hay que liberar la marca.
    if (iniciada) {
      try { await transaction.rollback(); } catch { /* ya no habia transaccion abierta */ }
    }
    // Libera el lock optimista para permitir un reintento si esto fallo. Si
    // tampoco se puede (SQL caido), queda para liberarEnviosColgados().
    try {
      await pool.request()
        .input('idEnvio', sql.UniqueIdentifier, idEnvio)
        .query('UPDATE rip.CONTEO_ENVIOS SET PREPROCESADO=0 WHERE ID=@idEnvio AND ISNULL(PROCESADO,0)=0');
    } catch (errLiberar) {
      log(`No se pudo liberar la marca del envio ${idEnvio}: ${errLiberar.message}`);
    }
    return { success: false, respuesta: err.message };
  }
}

// Libera los envios marcados como "procesando" que nunca terminaron (el proceso
// murio en medio) y que no tienen lineas guardadas. Se llama al arrancar el
// servicio; no toca los que este mismo proceso esta procesando en este momento.
//
// Primero se listan los candidatos saltando las filas bloqueadas (READPAST: un
// envio en curso tiene su fila de CONTEO_ENVIOS y sus lineas bloqueadas por la
// transaccion) y despues se libera cada uno por su ID. Un solo UPDATE que
// recorriera las dos tablas se cruzaba con un envio en curso y SQL Server
// cancelaba a uno de los dos por deadlock (visto en la prueba).
export async function liberarEnviosColgados() {
  const pool = await getPool();
  const candidatos = await pool.request().query(`
    SELECT E.ID FROM rip.CONTEO_ENVIOS E WITH (READPAST)
    WHERE E.PREPROCESADO=1 AND ISNULL(E.PROCESADO,0)=0
      AND NOT EXISTS (SELECT 1 FROM rip.CONTEOLIN L WITH (READPAST) WHERE L.IDENVIO=E.ID)
  `);
  let liberados = 0;
  for (const { ID } of candidatos.recordset) {
    if (enviosEnProceso.estaEnCurso(String(ID).toUpperCase())) continue;
    for (let intento = 1; ; intento++) {
      try {
        const r = await pool.request()
          .input('idEnvio', sql.UniqueIdentifier, ID)
          .query(`
            UPDATE rip.CONTEO_ENVIOS SET PREPROCESADO=0
            WHERE ID=@idEnvio AND PREPROCESADO=1 AND ISNULL(PROCESADO,0)=0
              AND NOT EXISTS (SELECT 1 FROM rip.CONTEOLIN WHERE IDENVIO=@idEnvio)
          `);
        liberados += r.rowsAffected[0];
        break;
      } catch (err) {
        if (err.number !== 1205 || intento >= 3) throw err; // 1205 = elegido victima de deadlock
      }
    }
  }
  return liberados;
}

async function procesarBatchDesdeJson(desconectado) {
  const { idConteo: idEnvio, fecha, codUsuario, codConteo, conteo, unidades } = desconectado;
  const lineas = typeof conteo === 'string' ? JSON.parse(conteo) : conteo;

  if (!Array.isArray(lineas) || lineas.length === 0) {
    return { success: false, respuesta: 'El conteo debe tener al menos un registro.' };
  }

  return procesarBatch({ idEnvio, fecha, codUsuario, codConteo, unidadesEsperadas: unidades, lineas });
}

export async function agregarArticuloBatch(body) {
  return procesarBatchDesdeJson(body);
}

export async function agregarArticuloBatchComprimido(gzipBase64Text) {
  const jsonText = zlib.gunzipSync(Buffer.from(gzipBase64Text, 'base64')).toString('utf-8');
  return procesarBatchDesdeJson(JSON.parse(jsonText));
}
