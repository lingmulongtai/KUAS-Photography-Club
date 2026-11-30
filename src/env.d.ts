declare namespace App {
  interface Locals {
    alternateHome?: string;
  }
}

declare module 'meshoptimizer/reference' {
  export const MeshoptDecoder: Omit<typeof import('meshoptimizer/decoder').MeshoptDecoder, 'useWorkers'>;
}
