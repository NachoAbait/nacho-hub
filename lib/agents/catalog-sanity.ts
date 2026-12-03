/**
 * Chequeos y limpieza para lo que el parser (Lucas) extrae de Apple Watch, antes de guardarlo.
 *
 * El 02-12-2026 aparecieron varias veces la misma familia de bug: el modelo "sabe" un dato del
 * producto (que la Ultra siempre tiene celular, que esta unidad es de 44mm, que es de Titanio) y lo
 * escribe DENTRO del texto del modelo, pero el campo separado que se supone que guarda ese dato
 * (cellular, screen_mm) queda sin tocar o en false — esa contradicción interna rompía el matcheo
 * contra el catálogo más adelante (dos textos que deberían ser la misma clave, no lo eran).
 *
 * La regla acá es siempre la misma: el campo estructurado manda. Esto nunca INVENTA un valor nuevo
 * salvo la excepción ya documentada de la Ultra (regla 4 del playbook de Lucas) — lo que hace es
 * sacar del texto del modelo lo que ya tiene que vivir aparte, para que las dos representaciones del
 * mismo producto vuelvan a decir lo mismo.
 */

export interface SanitizedWatchItem {
  model: string;
  cellular: boolean;
  screen_mm: number | null;
  /** Vacío si no hubo nada que corregir. */
  warnings: string[];
}

const CELL_WORD_TEST = /\b(cell|cellular)\b/i;
const CELL_WORD_REPLACE = /\b(cell|cellular)\b/gi;
const MATERIAL_WORDS_TEST = /\b(aluminio|aluminum|titanio|titanium|acero|steel)\b/i;
const MATERIAL_WORDS_REPLACE = /\b(aluminio|aluminum|titanio|titanium|acero|steel)\b/gi;
const MM_SUFFIX = /\b(\d{2})mm\b/i;

function squeeze(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

export function sanitizeWatchItem(input: { model: string; cellular: boolean; screen_mm: number | null }): SanitizedWatchItem {
  const warnings: string[] = [];
  let model = input.model;
  let cellular = input.cellular;
  let screen_mm = input.screen_mm;

  // Excepción ya documentada en el playbook de Lucas (regla 4): la Watch Ultra viene SIEMPRE con
  // celular, Apple no fabrica una sin esa conectividad. Si el modelo la nombra y el campo dice
  // false, el campo es el que está mal, no al revés.
  if (/\bultra\b/i.test(model) && !cellular) {
    cellular = true;
    warnings.push(`"${input.model}": es Ultra, forcé cellular=true (nunca existe sin celular)`);
  }

  if (CELL_WORD_TEST.test(model)) {
    const before = model;
    model = squeeze(model.replace(CELL_WORD_REPLACE, ""));
    if (!cellular) {
      cellular = true;
      warnings.push(`"${before}": tenía "Cell" en el modelo pero cellular quedó en false, lo corregí`);
    } else {
      warnings.push(`"${before}": "Cell" estaba pegado al modelo en vez de ir solo en cellular, lo saqué del texto`);
    }
  }

  // Diámetro de caja pegado al modelo ("SE 3 44mm") en vez de separado en screen_mm — visto en vivo
  // con un Apple Watch SE 3 44mm cuyo costo nunca se actualizaba porque la clave de comparación no
  // coincidía con la del catálogo (que SÍ lo tiene en attributes.screen, separado).
  const mm = model.match(MM_SUFFIX);
  if (mm) {
    const before = model;
    model = squeeze(model.replace(mm[0], ""));
    if (screen_mm == null) {
      screen_mm = Number(mm[1]);
      warnings.push(`"${before}": el diámetro estaba pegado al modelo, lo separé a screen_mm (${screen_mm}mm)`);
    } else {
      warnings.push(`"${before}": tenía el diámetro pegado al modelo Y en screen_mm por separado, dejé solo el campo`);
    }
  }

  // El material (Aluminio/Titanio/Acero) nunca se muestra al cliente (decisión de Nacho,
  // 02-12-2026: "nadie lo pregunta, no influye") y tampoco entra en la clave de comparación — así
  // que ni vale la pena guardarlo aparte, se descarta del todo.
  if (MATERIAL_WORDS_TEST.test(model)) {
    const before = model;
    model = squeeze(model.replace(MATERIAL_WORDS_REPLACE, ""));
    warnings.push(`"${before}": le saqué el material del nombre (nunca se muestra)`);
  }

  // "AppleWatch" pegado, sin espacio — el proveedor lo escribe así seguido y después el catálogo
  // público le anteponía "Apple Watch" de nuevo porque no lo reconocía, quedando repetido.
  if (/^applewatch\b/i.test(model)) {
    const before = model;
    model = squeeze(model.replace(/^applewatch\b/i, "Apple Watch"));
    warnings.push(`"${before}": "AppleWatch" sin espacio, lo separé`);
  }

  return { model, cellular, screen_mm, warnings };
}
