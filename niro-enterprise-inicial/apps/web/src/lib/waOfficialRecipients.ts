/** Parse the simple one-recipient-per-line format used by the campaign wizard. */
export function parseOfficialRecipients(text: string, variablesCount: number) {
  // Sin variables aceptamos CUALQUIER separador (espacio, coma, punto y coma, tab o salto de
  // línea) para que el usuario pueda pegar la lista en el formato que sea. Con variables cada
  // línea es "numero, var1, var2…", así que ahí sí separamos solo por salto de línea.
  // Un número escrito con espacios ("0981 123 456", "+595 981 123456") es UN número: antes se partía en 3-4
  // números basura. Cada trozo separado por salto de línea, coma, punto y coma o tab se toma entero si sin espacios
  // tiene largo de teléfono; si no (varios números separados por espacios), se separa por espacios.
  const lines = variablesCount === 0
    ? text.split(/[\n,;\t]+/).map(chunk => chunk.trim()).filter(Boolean).flatMap(chunk =>
        /^\+?[\d\s().-]+$/.test(chunk) && /^\d{7,15}$/.test(chunk.replace(/[+\s().-]/g, '')) ? [chunk] : chunk.split(/\s+/).filter(Boolean))
    : text.split(/\n+/).map(line => line.trim()).filter(Boolean);
  const rows = lines.map(line => {
    const parts = line.split(/[,;\t]/).map(value => value.trim());
    const rawPhone = parts[0] || '';
    const phone = rawPhone.replace(/[+\s().-]/g, '');
    return { phone, vars: parts.slice(1) };
  });
  const invalid = rows.filter(row => !/^[1-9]\d{6,14}$/.test(row.phone) || row.vars.length !== variablesCount || row.vars.some(value => !value));
  const recipients = Array.from(new Map(rows.map(row => [row.phone, row])).values());
  return { recipients, invalid, duplicates: rows.length - recipients.length };
}
