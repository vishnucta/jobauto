-- How a resume lays out its roles (jobauto fork): as every theme has, or as a
-- "career contour". Only a new column on Theme; every existing theme keeps
-- STANDARD, and no other table is touched.

-- CreateEnum
CREATE TYPE "ResumeStructure" AS ENUM ('STANDARD', 'CONTOUR');

-- AlterTable
ALTER TABLE "Theme" ADD COLUMN     "structure" "ResumeStructure" NOT NULL DEFAULT 'STANDARD';
