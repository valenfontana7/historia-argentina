import { execSync } from "node:child_process";

function run(command) {
  execSync(command, { stdio: "inherit" });
}

run("npx prisma generate");

// VERCEL_ENV también puede estar definido en un build local tras `vercel pull`.
// El ID identifica el despliegue de Vercel que está ejecutando el build.
const despliegueDeProduccion =
  process.env.VERCEL_ENV === "production" && Boolean(process.env.VERCEL_DEPLOYMENT_ID);

if (despliegueDeProduccion) {
  run("npx prisma migrate deploy");
} else {
  console.warn(
    "[vercel-build] Las migraciones automáticas se aplican en los despliegues de producción.",
  );
}

run("npx tsx scripts/cronicas-validar.ts");
run("npm run build -w @museoargent/video-contracts");
run("npx next build");
