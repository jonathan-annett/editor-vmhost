// vitest reads a file as text when asked with ?raw.
declare module "*?raw" {
  const text: string;
  export default text;
}
