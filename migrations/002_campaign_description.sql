-- Lets you write down what each campaign is for (its goal / audience)
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS description TEXT NOT NULL DEFAULT '';
