import type { Metadata } from "next";
import Link from "next/link";
import { EtiquetaCta } from "@/components/ui/FlechaCta";
import { notFound } from "next/navigation";
import { SalidasDeSala } from "@/components/museo/SalidasDeSala";
import { ContextoTemporal } from "@/components/exploracion/ContextoTemporal";
import { PosicionEnTimeline } from "@/components/exploracion/PosicionEnTimeline";
import { SabiasQue } from "@/components/exploracion/SabiasQue";
import { AvisoEfemerideSugerida } from "@/components/exploracion/AvisoEfemerideSugerida";
import { EfemerideNarrativa } from "@/components/exploracion/EfemerideNarrativa";
import { BotonFavorito } from "@/components/engagement/BotonFavorito";
import { RegistrarVisita } from "@/components/engagement/RegistrarVisita";
import { RecientementeVisitado } from "@/components/engagement/RecientementeVisitado";
import { MigasDePan } from "@/components/seo/MigasDePan";
import { Reveal } from "@/components/ui/Reveal";
import { BotonCompartir } from "@/components/BotonCompartir";
import { BoletinForm } from "@/components/BoletinForm";
import { slugDeCategoria } from "@/data/categorias";
import {
  efemerides,
  formatearFechaCalendario,
  obtenerEfemeride,
  resolverEfemerideParaFecha,
  vecinas,
} from "@/data/efemerides";
import { narrativaDeEfemeride } from "@/data/efemerides-narrativa";
import { obtenerVarios } from "@/data/personajes";
import { cronicas } from "@/content/cronicas/registro";
import { obtenerNodo } from "@/lib/grafo/queries";
import { obtenerSalidasPagina } from "@/lib/grafo/obtener-salidas-pagina";
import { construirMetadata } from "@/lib/seo/metadata";
import { sitio } from "@/lib/site.config";
import { eventoJsonLd, migajasJsonLd } from "@/lib/seo/jsonld";
import { KICKER_EFEMERIDE_SUGERIDA } from "@/lib/copy";
import { hoyEnArgentina } from "@/lib/fechas";

type Props = {
  params: Promise<{ dia: string }>;
  searchParams: Promise<{ sugerida?: string }>;
};

export function generateStaticParams() {
  return efemerides.map((e) => ({ dia: e.dia }));
}

export async function generateMetadata({ params }: Props): Promise<Metadata> {
  const { dia } = await params;
  const efemeride = obtenerEfemeride(dia);
  if (!efemeride) return {};
  return construirMetadata({
    titulo: `¿Qué pasó un ${efemeride.fecha} en Argentina? ${efemeride.titulo}`,
    descripcion: `${efemeride.fecha} de ${efemeride.anio}: ${efemeride.titulo}. La historia del día, contada en 90 segundos.`,
    ruta: `/hoy/${dia}`,
    tipo: "article",
    imagen: `${sitio.url}/hoy/${dia}/opengraph-image`,
  });
}

export default async function EfemeridePage({ params, searchParams }: Props) {
  const { dia } = await params;
  const { sugerida } = await searchParams;
  const efemeride = obtenerEfemeride(dia);
  if (!efemeride) notFound();

  const { mes, dia: diaHoy } = hoyEnArgentina();
  const fechaHoy = formatearFechaCalendario(mes, diaHoy);
  const esSugerida = sugerida === "1";
  const narrativa = narrativaDeEfemeride(dia);
  const adicional = efemeride.hechoAdicional;
  const { efemeride: efemerideHoy, esExacta: hoyExacta } =
    resolverEfemerideParaFecha(mes, diaHoy);
  const hrefDiaActual = hoyExacta
    ? `/hoy/${efemerideHoy.dia}`
    : `/hoy/${efemerideHoy.dia}?sugerida=1`;

  const navegacion = vecinas(dia);
  const personajesRelacionados = obtenerVarios(efemeride.relacionados);
  const nodo = obtenerNodo("evento", dia);
  const salidas = obtenerSalidasPagina(nodo);
  const catSlug = slugDeCategoria(efemeride.categoria);

  const cronicasRel = cronicas.filter((c) =>
    efemeride.relacionados.includes(c.protagonista.slug),
  );

  const rutaActual = `/hoy/${dia}`;
  const hrefHoySinQuery = hrefDiaActual.split("?")[0] ?? hrefDiaActual;
  // Evitar href duplicado cuando la página es la efeméride de hoy (rompe keys en migas).
  const migajas = [
    { nombre: "Inicio", href: "/" },
    ...(hrefHoySinQuery !== rutaActual
      ? [{ nombre: "Hoy", href: hrefDiaActual }]
      : []),
    ...(catSlug
      ? [{ nombre: efemeride.categoria, href: `/categorias/${catSlug}` }]
      : []),
    { nombre: efemeride.titulo, href: rutaActual },
  ];

  const jsonLd = [
    eventoJsonLd({
      titulo: efemeride.titulo,
      descripcion: efemeride.historia[0] ?? "",
      dia: efemeride.dia,
      fecha: efemeride.fecha,
      anio: efemeride.anio,
      categoria: efemeride.categoria,
    }),
    migajasJsonLd(migajas),
  ];

  return (
    <article className="mx-auto max-w-3xl px-5 pb-28 pt-32">
      <RegistrarVisita titulo={efemeride.titulo} tipo="evento" />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd) }}
      />

      <MigasDePan migajas={migajas} />

      {esSugerida && (
        <Reveal className="mb-10">
          <AvisoEfemerideSugerida
            fechaConsultada={fechaHoy}
            fechaEfemeride={efemeride.fecha}
          />
        </Reveal>
      )}

      <Reveal>
        <p className="kicker text-center">
          {esSugerida ? (
            <>
              {KICKER_EFEMERIDE_SUGERIDA} ·{" "}
              <span className="text-tinta">{efemeride.fecha}</span>
            </>
          ) : (
            <>
              Un día como hoy ·{" "}
              {catSlug ? (
                <Link href={`/categorias/${catSlug}`} className="hover:text-oro-claro">
                  {efemeride.categoria}
                </Link>
              ) : (
                efemeride.categoria
              )}
            </>
          )}
        </p>
        <p className="titulo-display mt-8 text-center text-5xl font-semibold leading-none text-oro sm:text-[5.5rem] lg:text-[7rem]">
          {efemeride.anio}
        </p>
        <p className="mt-3 text-center text-sm uppercase tracking-[0.3em] text-tinta-suave">
          {efemeride.fecha}
        </p>
        <div className="filete mx-auto my-10 w-32" />
        <h1 className="titulo-display text-center text-4xl font-semibold leading-tight sm:text-5xl">
          {efemeride.titulo}
        </h1>
      </Reveal>

      <Reveal className="mt-8 flex justify-center">
        <BotonFavorito href={`/hoy/${dia}`} titulo={efemeride.titulo} tipo="evento" />
      </Reveal>

      <Reveal className="mt-14">
        {narrativa ? (
          <>
            <EfemerideNarrativa narrativa={narrativa} />
            <div className="prosa mt-10">
              {efemeride.historia.map((parrafo, i) => (
                <p key={i}>{parrafo}</p>
              ))}
            </div>
          </>
        ) : (
          <div className="prosa capitular">
            {efemeride.historia.map((parrafo, i) => (
              <p key={i}>{parrafo}</p>
            ))}
          </div>
        )}
      </Reveal>

      {adicional && (
        <Reveal className="mt-14">
          <section
            id={adicional.id}
            aria-labelledby={`${adicional.id}-titulo`}
            className="scroll-mt-28 rounded-2xl border border-linea px-5 py-6 sm:px-8 sm:py-8"
          >
            <p className="kicker">También un {efemeride.fecha} · {adicional.anio}</p>
            <h2
              id={`${adicional.id}-titulo`}
              className="titulo-display mt-3 text-2xl font-semibold sm:text-3xl"
            >
              {adicional.titulo}
            </h2>
            <div className="prosa mt-4">
              <p>{adicional.historia}</p>
            </div>
            <div className="mt-5 flex flex-wrap gap-x-5 gap-y-3 text-sm">
              <Link
                href={`/cronicas/${adicional.cronicaSlug}`}
                className="text-oro-claro underline underline-offset-4"
              >
                {adicional.cronicaTitulo}
              </Link>
              <a
                href={adicional.fuenteUrl}
                className="text-tinta-suave underline underline-offset-4 hover:text-oro-claro"
              >
                {adicional.fuenteTitulo}
              </a>
            </div>
          </section>
        </Reveal>
      )}

      {nodo && <PosicionEnTimeline anio={efemeride.anio} />}
      {nodo && <SabiasQue origen={nodo} />}
      {nodo && <ContextoTemporal nodo={nodo} deltaAnios={20} />}

      {personajesRelacionados.length > 0 && (
        <Reveal className="mt-14">
          <p className="kicker">Protagonistas</p>
          <div className="mt-5 flex flex-wrap gap-3">
            {personajesRelacionados.map((p) => (
              <Link
                key={p.slug}
                href={`/panteon/${p.slug}`}
                className="group rounded-full border border-linea px-5 py-2.5 text-sm text-tinta-suave transition-colors hover:border-oro/50 hover:text-oro-claro"
              >
                <EtiquetaCta>{p.nombre}</EtiquetaCta>
              </Link>
            ))}
          </div>
        </Reveal>
      )}

      {cronicasRel.length > 0 && (
        <Reveal className="mt-14">
          <p className="kicker">Historias relacionadas</p>
          <div className="mt-5 flex flex-wrap gap-3">
            {cronicasRel.map((c) => (
              <Link
                key={c.slug}
                href={`/cronicas/${c.slug}`}
                className="group rounded-full border border-linea px-5 py-2.5 text-sm text-tinta-suave transition-colors hover:border-oro/50 hover:text-oro-claro"
              >
                <EtiquetaCta>{c.titulo}</EtiquetaCta>
              </Link>
            ))}
          </div>
        </Reveal>
      )}

      <Reveal className="mt-14 flex flex-col items-center gap-4 sm:flex-row sm:justify-center">
        <BotonCompartir
          titulo={`${efemeride.fecha} de ${efemeride.anio}: ${efemeride.titulo}`}
          texto={`Un día como hoy en la historia argentina: ${efemeride.titulo} (${efemeride.anio}).`}
          ruta={`/hoy/${efemeride.dia}`}
          utmCampaign="efemeride"
        />
        <Link
          href="/recorridos"
          className="group rounded-full border border-linea px-6 py-3 text-sm text-tinta-suave transition-colors hover:border-oro/40 hover:text-oro-claro"
        >
          <EtiquetaCta>Seguir un recorrido</EtiquetaCta>
        </Link>
      </Reveal>

      {navegacion && (
        <Reveal className="mt-16">
          <div className="grid grid-cols-1 gap-4 border-t border-linea-suave pt-8 sm:grid-cols-2">
            <Link href={`/hoy/${navegacion.anterior.dia}`} className="group">
              <p className="text-xs uppercase tracking-[0.2em] text-tinta-tenue">
                <EtiquetaCta>{`← ${navegacion.anterior.fecha}`}</EtiquetaCta>
              </p>
              <p className="mt-2 line-clamp-2 text-sm leading-snug text-tinta-suave transition-colors group-hover:text-oro-claro">
                {navegacion.anterior.titulo}
              </p>
            </Link>
            <Link href={`/hoy/${navegacion.siguiente.dia}`} className="group sm:text-right">
              <p className="text-xs uppercase tracking-[0.2em] text-tinta-tenue">
                <EtiquetaCta>{navegacion.siguiente.fecha}</EtiquetaCta>
              </p>
              <p className="mt-2 line-clamp-2 text-sm leading-snug text-tinta-suave transition-colors group-hover:text-oro-claro">
                {navegacion.siguiente.titulo}
              </p>
            </Link>
          </div>
        </Reveal>
      )}

      <SalidasDeSala
        salidas={salidas}
        origen={nodo ?? { tipo: "evento", slug: dia }}
        tituloExhibicion={efemeride.titulo}
      />

      <RecientementeVisitado excluirHref={`/hoy/${dia}`} />

      <Reveal className="mt-20 rounded-sm border border-linea bg-fondo-2 p-8 text-center sm:p-10">
        <p className="titulo-display text-2xl font-semibold">
          Avisame cuando salga el boletín
        </p>
        <p className="mx-auto mt-3 max-w-md text-sm leading-relaxed text-tinta-suave">
          Estamos armando un email con historias argentinas. Dejá tu correo y te
          avisamos cuando empiece a salir.
        </p>
        <div className="mt-6">
          <BoletinForm />
        </div>
      </Reveal>
    </article>
  );
}
