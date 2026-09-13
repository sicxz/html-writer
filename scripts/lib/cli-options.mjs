function assertOptionName(option, label) {
  if (typeof option !== "string" || !option.startsWith("--") || option.length === 2) {
    throw new Error(`${label} must be a long option beginning with --.`);
  }
}

/**
 * Parse the small, non-positional command-line interfaces used by release
 * automation. Unknown, duplicate, and incomplete options are rejected so a
 * release command never silently proceeds with an unintended argument set.
 */
export function parseCliOptions(
  argumentsList,
  { valueOptions = [], booleanOptions = [] } = {},
) {
  const valueNames = new Set(valueOptions);
  const booleanNames = new Set(booleanOptions);
  for (const option of [...valueNames, ...booleanNames]) {
    assertOptionName(option, "CLI option");
  }
  for (const option of valueNames) {
    if (booleanNames.has(option)) {
      throw new Error(`CLI option ${option} cannot be both a value and boolean option.`);
    }
  }

  const options = {};
  for (let index = 0; index < argumentsList.length; index += 1) {
    const argument = argumentsList[index];
    const separator = argument.indexOf("=");
    const name = separator >= 0 ? argument.slice(0, separator) : argument;
    if (!valueNames.has(name) && !booleanNames.has(name)) {
      throw new Error(`Unknown option: ${argument}`);
    }
    const key = name.slice(2);
    if (Object.hasOwn(options, key)) {
      throw new Error(`Duplicate option: ${name}`);
    }
    if (booleanNames.has(name)) {
      if (separator >= 0) {
        throw new Error(`Boolean option ${name} does not accept a value.`);
      }
      options[key] = true;
      continue;
    }

    const value = separator >= 0 ? argument.slice(separator + 1) : argumentsList[index + 1];
    if (!value || value.startsWith("--")) {
      throw new Error(`Missing value for ${name}.`);
    }
    options[key] = value;
    if (separator < 0) {
      index += 1;
    }
  }
  return options;
}
