/** Parse the simple one-recipient-per-line format used by the campaign wizard. */
export function parseOfficialRecipients(text: string, variablesCount: number) {
  const rows = text.split(/\n+/).filter(line => line.trim()).map(line => {
    const parts = line.split(/[,;\t]/).map(value => value.trim());
    const rawPhone = parts[0] || '';
    const phone = rawPhone.replace(/[+\s().-]/g, '');
    return { phone, vars: parts.slice(1) };
  });
  const invalid = rows.filter(row => !/^[1-9]\d{6,14}$/.test(row.phone) || row.vars.length !== variablesCount || row.vars.some(value => !value));
  const recipients = Array.from(new Map(rows.map(row => [row.phone, row])).values());
  return { recipients, invalid, duplicates: rows.length - recipients.length };
}
