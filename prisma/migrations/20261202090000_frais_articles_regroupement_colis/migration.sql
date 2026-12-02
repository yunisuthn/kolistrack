-- AlterTable
ALTER TABLE "Article" ADD COLUMN     "fraisTransitaire" DECIMAL(14,2);

-- AlterTable
ALTER TABLE "Colis" ADD COLUMN     "regroupeAvec" TEXT;
