ALTER TABLE "Mecenas" ADD COLUMN "confirmacionPagoPendienteEn" TIMESTAMP(3);

CREATE TABLE "CheckoutMensualMercadoPago" (
    "id" TEXT NOT NULL,
    "mpPlanId" TEXT NOT NULL,
    "mecenasId" TEXT NOT NULL,

    CONSTRAINT "CheckoutMensualMercadoPago_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "CheckoutMensualMercadoPago_mpPlanId_key" ON "CheckoutMensualMercadoPago"("mpPlanId");
CREATE INDEX "CheckoutMensualMercadoPago_mecenasId_idx" ON "CheckoutMensualMercadoPago"("mecenasId");

ALTER TABLE "CheckoutMensualMercadoPago" ADD CONSTRAINT "CheckoutMensualMercadoPago_mecenasId_fkey"
    FOREIGN KEY ("mecenasId") REFERENCES "Mecenas"("id") ON DELETE CASCADE ON UPDATE CASCADE;
