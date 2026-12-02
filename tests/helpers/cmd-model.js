// Pure-logic model of how a command line reaches a program on Windows through
// `cmd.exe /d /s /c "<line>"` (what Node runs for `shell: true`), so the cmd.exe quoting
// can be tested on any platform.
// Phase 1: %VAR% expansion (command-line mode: undefined names are left unchanged).
// Phase 2: `^` escapes the next character outside quotes, `"` toggles quoting, unquoted
// `& | < >` are command operators. Then MSVCRT / CommandLineToArgvW argument parsing.

export function cmdPercent(line, env) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '%') {
      const end = line.indexOf('%', i + 1);
      if (end > i + 1) {
        const name = line.slice(i + 1, end);
        const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
        if (key !== undefined) {
          out += env[key];
          i = end + 1;
          continue;
        }
        out += '%' + name;
        i = end;
        continue; // keep it, rescan from the closing %
      }
    }
    out += line[i];
    i++;
  }
  return out;
}

export function cmdSpecial(line) {
  let text = '';
  let quoted = false;
  const operators = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (c === '"') {
      quoted = !quoted;
      text += c;
      continue;
    }
    if (!quoted && c === '^') {
      i++;
      if (i < line.length) text += line[i];
      continue;
    }
    if (!quoted && '&|<>'.includes(c)) operators.push(c);
    text += c;
  }
  return { text, operators };
}

export function argv(cmdline) {
  const args = [];
  let i = 0;
  const n = cmdline.length;
  while (i < n) {
    while (i < n && (cmdline[i] === ' ' || cmdline[i] === '\t')) i++;
    if (i >= n) break;
    let arg = '';
    let quoted = false;
    while (i < n && (quoted || (cmdline[i] !== ' ' && cmdline[i] !== '\t'))) {
      let backslashes = 0;
      while (cmdline[i] === '\\') {
        backslashes++;
        i++;
      }
      if (cmdline[i] === '"') {
        arg += '\\'.repeat(Math.floor(backslashes / 2));
        if (backslashes % 2 === 1) {
          arg += '"';
          i++;
          continue;
        }
        if (quoted && cmdline[i + 1] === '"') {
          arg += '"';
          i += 2;
          continue;
        }
        quoted = !quoted;
        i++;
        continue;
      }
      arg += '\\'.repeat(backslashes);
      if (i < n && (quoted || (cmdline[i] !== ' ' && cmdline[i] !== '\t'))) {
        arg += cmdline[i];
        i++;
      }
    }
    args.push(arg);
  }
  return args;
}

/**
 * The arguments `prog` receives for `line` (`prog <args>`), and the operators cmd.exe
 * acted on. `batch`: prog is a .cmd/.bat shim running `node script %*`, whose argument
 * text is parsed by cmd.exe a second time.
 */
export function throughCmd(line, env, batch = false) {
  const first = cmdSpecial(cmdPercent(line, env));
  let text = first.text;
  const operators = [...first.operators];
  if (batch) {
    const rest = text.replace(/^\S+\s?/, '');
    const second = cmdSpecial(`node script ${rest}`);
    operators.push(...second.operators);
    text = second.text.replace(/^node script/, 'prog');
  }
  return { args: argv(text).slice(1), operators };
}
