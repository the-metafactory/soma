/** The value after `args[index]`, or undefined when it is absent, empty or itself a flag. */
export function optionValue(args: readonly string[], index: number): string | undefined {
  const value = args[index + 1];
  return !value || value.startsWith("--") ? undefined : value;
}

export function readOption(args: string[], index: number, name: string): string {
  const value = optionValue(args, index);

  if (value === undefined) {
    throw new Error(`${name} requires a value.`);
  }

  return value;
}
