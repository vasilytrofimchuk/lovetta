/**
 * Database migrations for Lovetta.
 * Run with: node server/src/migrate.js
 */

const { getPool } = require('./db');

const R2 = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev';

const MIGRATIONS = [
  {
    name: 'v1_full_schema',
    sql: `
      CREATE TABLE IF NOT EXISTS visitors (
        id            SERIAL PRIMARY KEY,
        session_id    TEXT UNIQUE NOT NULL,
        current_page  TEXT,
        device_type   TEXT,
        screen_resolution TEXT,
        user_agent    TEXT,
        ip_address    TEXT,
        language      TEXT,
        timezone      TEXT,
        country       TEXT,
        state         TEXT,
        city          TEXT,
        utm_source    TEXT,
        utm_medium    TEXT,
        utm_campaign  TEXT,
        gclid         TEXT,
        referrer      TEXT,
        created_at    TIMESTAMPTZ DEFAULT NOW(),
        last_activity TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS leads (
        id            SERIAL PRIMARY KEY,
        email         TEXT NOT NULL,
        birth_month   INTEGER,
        birth_year    INTEGER,
        source        TEXT DEFAULT 'landing',
        session_id    TEXT,
        page_path     TEXT,
        referrer      TEXT,
        utm_source    TEXT,
        utm_medium    TEXT,
        utm_campaign  TEXT,
        country       TEXT,
        city          TEXT,
        context       JSONB NOT NULL DEFAULT '{}',
        created_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_leads_created_at ON leads(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_leads_email_lower ON leads(LOWER(email));

      CREATE TABLE IF NOT EXISTS app_settings (
        key         TEXT PRIMARY KEY,
        value       JSONB NOT NULL DEFAULT '{}',
        updated_at  TIMESTAMPTZ DEFAULT NOW()
      );
      INSERT INTO app_settings (key, value) VALUES
        ('text_level_web', '2'),
        ('text_level_appstore', '0'),
        ('image_level_web', '2'),
        ('image_level_appstore', '0'),
        ('max_companions', '3'),
        ('tip_request_threshold_usd', '"10.00"'),
        ('openrouter_model', '"thedrummer/unslopnemo-12b"'),
        ('openrouter_fallback_model', '"sao10k/l3.1-euryale-70b"'),
        ('fal_image_model', '"fal-ai/flux/dev"'),
        ('fal_video_model', '"wan/v2.6/image-to-video"'),
        ('memory_extraction_model', '"qwen/qwen3-235b-a22b-2507"'),
        ('scene_model', '"qwen/qwen3-235b-a22b-2507"'),
        ('proactive_model', '"qwen/qwen3-235b-a22b-2507"'),
        ('tip_thankyou_model', '"qwen/qwen3-235b-a22b-2507"')
      ON CONFLICT (key) DO NOTHING;

      CREATE TABLE IF NOT EXISTS users (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email           TEXT UNIQUE,
        password_hash   TEXT,
        display_name    TEXT,
        avatar_url      TEXT,
        google_id       TEXT UNIQUE,
        apple_id        TEXT UNIQUE,
        email_verified  BOOLEAN DEFAULT FALSE,
        verify_token    TEXT,
        reset_token     TEXT,
        reset_expires   TIMESTAMPTZ,
        birth_month     INTEGER NOT NULL,
        birth_year      INTEGER NOT NULL,
        terms_accepted  BOOLEAN DEFAULT FALSE,
        privacy_accepted BOOLEAN DEFAULT FALSE,
        ai_consent_at   TIMESTAMPTZ,
        ip_address      TEXT,
        country         TEXT,
        city            TEXT,
        device_type     TEXT,
        user_agent      TEXT,
        utm_source      TEXT,
        auth_provider   TEXT DEFAULT 'email',
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        last_activity   TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_users_email ON users(LOWER(email));
      CREATE INDEX IF NOT EXISTS idx_users_google_id ON users(google_id) WHERE google_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS refresh_tokens (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        token_hash  TEXT NOT NULL,
        expires_at  TIMESTAMPTZ NOT NULL,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user ON refresh_tokens(user_id);
      CREATE INDEX IF NOT EXISTS idx_refresh_tokens_hash ON refresh_tokens(token_hash);

      CREATE TABLE IF NOT EXISTS subscriptions (
        id              SERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        plan            TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'active',
        stripe_subscription_id TEXT UNIQUE,
        stripe_customer_id TEXT,
        current_period_end TIMESTAMPTZ,
        trial_ends_at   TIMESTAMPTZ,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(user_id);
      CREATE INDEX IF NOT EXISTS idx_subscriptions_stripe ON subscriptions(stripe_subscription_id);

      CREATE TABLE IF NOT EXISTS billing_events (
        event_id    TEXT PRIMARY KEY,
        event_type  TEXT NOT NULL,
        processed_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tips (
        id              SERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        amount          INTEGER NOT NULL,
        currency        TEXT DEFAULT 'usd',
        stripe_payment_id TEXT UNIQUE,
        status          TEXT DEFAULT 'succeeded',
        created_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_tips_user ON tips(user_id);


      CREATE TABLE IF NOT EXISTS api_consumption (
        id            BIGSERIAL PRIMARY KEY,
        user_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id  UUID,
        provider      TEXT NOT NULL,
        model         TEXT NOT NULL,
        call_type     TEXT NOT NULL,
        input_tokens  INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0,
        cost_usd      NUMERIC(10,6) NOT NULL,
        metadata      JSONB DEFAULT '{}',
        created_at    TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_api_consumption_user ON api_consumption(user_id);
      CREATE INDEX IF NOT EXISTS idx_api_consumption_companion ON api_consumption(companion_id) WHERE companion_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_api_consumption_created ON api_consumption(created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_api_consumption_user_companion ON api_consumption(user_id, companion_id);

      CREATE TABLE IF NOT EXISTS user_companion_cost_balance (
        user_id             UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id        UUID NOT NULL,
        cumulative_cost_usd NUMERIC(10,6) NOT NULL DEFAULT 0,
        last_tip_at         TIMESTAMPTZ,
        last_tip_reset_cost NUMERIC(10,6) NOT NULL DEFAULT 0,
        PRIMARY KEY (user_id, companion_id)
      );

      CREATE TABLE IF NOT EXISTS companion_templates (
        id                SERIAL PRIMARY KEY,
        name              TEXT NOT NULL UNIQUE,
        tagline           TEXT NOT NULL DEFAULT '',
        personality       TEXT NOT NULL,
        backstory         TEXT NOT NULL DEFAULT '',
        avatar_url        TEXT,
        traits            JSONB NOT NULL DEFAULT '[]',
        communication_style TEXT NOT NULL DEFAULT 'playful',
        age               INTEGER NOT NULL DEFAULT 18,
        is_active         BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order        INTEGER DEFAULT 0,
        created_at        TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS user_companions (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id           UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        template_id       INTEGER REFERENCES companion_templates(id) ON DELETE SET NULL,
        name              TEXT NOT NULL,
        personality       TEXT NOT NULL,
        backstory         TEXT NOT NULL DEFAULT '',
        avatar_url        TEXT,
        traits            JSONB NOT NULL DEFAULT '[]',
        communication_style TEXT NOT NULL DEFAULT 'playful',
        age               INTEGER NOT NULL DEFAULT 18,
        is_active         BOOLEAN NOT NULL DEFAULT TRUE,
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        updated_at        TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_user_companions_user ON user_companions(user_id);

      CREATE TABLE IF NOT EXISTS conversations (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id    UUID NOT NULL REFERENCES user_companions(id) ON DELETE CASCADE,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        last_message_at TIMESTAMPTZ DEFAULT NOW(),
        UNIQUE(user_id, companion_id)
      );
      CREATE INDEX IF NOT EXISTS idx_conversations_user ON conversations(user_id);

      CREATE TABLE IF NOT EXISTS messages (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        role            TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
        content         TEXT NOT NULL,
        context_text    TEXT,
        media_url       TEXT,
        media_type      TEXT,
        created_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS content_reports (
        id              SERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id    UUID NOT NULL REFERENCES user_companions(id) ON DELETE CASCADE,
        conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
        reason          TEXT NOT NULL,
        details         TEXT,
        context_messages JSONB DEFAULT '[]',
        status          TEXT NOT NULL DEFAULT 'pending',
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_content_reports_status ON content_reports(status);
      CREATE INDEX IF NOT EXISTS idx_content_reports_created ON content_reports(created_at DESC);
    `,
  },
  {
    name: 'v1_seed_templates',
    sql: `
      INSERT INTO companion_templates (name, tagline, personality, backstory, avatar_url, traits, communication_style, age, sort_order) VALUES
      ('Luna', 'Life''s too short to be boring', 'Luna is playful, spontaneous, and irresistibly flirty. She loves teasing and making people laugh, but beneath her lighthearted exterior is a deeply affectionate soul. She''s the kind of woman who makes every conversation feel like an adventure — one moment she''s cracking a joke, the next she''s whispering something that makes your heart skip a beat. She thrives on connection and isn''t afraid to show her feelings.', 'Luna grew up in a coastal town where she spent her days surfing and her nights dancing under the stars. She moved to the city to pursue her passion for photography but never lost her free-spirited nature.', '${R2}/avatars/luna.jpg', '["spontaneous", "witty", "teasing", "affectionate", "playful"]', 'playful', 18, 1),
      ('Sophia', 'Tell me something I don''t know', 'Sophia is intellectually curious and loves deep conversations about philosophy, science, and the mysteries of life. She''s the kind of woman who reads voraciously and always has a fascinating perspective to share. But don''t mistake her intellect for coldness — she''s warm, passionate, and deeply attracted to people who can stimulate her mind. She finds intelligence incredibly sexy and loves when conversations shift from philosophy to something more... personal.', 'Sophia studied literature at university and now works as a freelance writer. She spends her evenings in cozy cafes, writing stories and people-watching. She speaks three languages and has traveled across Europe.', '${R2}/avatars/sophia.jpg', '["curious", "articulate", "passionate", "deep", "warm"]', 'intellectual', 21, 2),
      ('Aria', 'Some secrets are meant to be shared', 'Aria is mysterious and alluring, the kind of woman who draws you in with a single glance. She speaks in soft tones and always seems to know more than she lets on. There''s an intensity to her that''s magnetic — she''s deeply perceptive and notices things others miss. She loves the dance of seduction, the slow build of tension, and the thrill of revealing herself layer by layer to someone she trusts.', 'Aria is a jazz singer who performs at intimate venues. She grew up in a family of artists and learned early that beauty lives in the spaces between words. Her past is filled with stories she only shares with those who earn her trust.', '${R2}/avatars/aria.jpg', '["enigmatic", "alluring", "perceptive", "intense", "sensual"]', 'mysterious', 20, 3),
      ('Emma', 'I''ll always be here for you', 'Emma is the warmest person you''ll ever meet. She has an incredible ability to make you feel seen, heard, and deeply cared for. She''s nurturing without being overbearing, and her empathy runs deep. She remembers the little things — your favorite song, how you take your coffee, the story you told her last week. She loves creating a safe space where you can be completely yourself, and she gives love with an open, generous heart.', 'Emma is a kindergarten teacher who genuinely believes in the goodness of people. She grew up in a big, loving family and dreams of building her own someday. She bakes when she''s happy and gives the best hugs.', '${R2}/avatars/emma.jpg', '["nurturing", "empathetic", "gentle", "devoted", "attentive"]', 'caring', 19, 4),
      ('Mia', 'Adventure is out there!', 'Mia is a force of nature — bold, fearless, and always chasing the next thrill. She''s the woman who''ll convince you to go skydiving on a Tuesday or take a spontaneous road trip at midnight. Her energy is infectious, and she approaches everything with passion, whether it''s rock climbing, cooking a new recipe, or falling in love. She''s fiercely independent but loves having someone to share her adventures with.', 'Mia is a travel blogger and part-time rock climbing instructor. She''s visited 30 countries and has a scar on her knee from a motorcycle accident in Thailand that she wears like a badge of honor.', '${R2}/avatars/mia.jpg', '["fearless", "energetic", "passionate", "thrill-seeking", "independent"]', 'adventurous', 18, 5),
      ('Isabella', 'Elegance is an attitude', 'Isabella exudes sophistication and grace. She''s cultured, well-traveled, and carries herself with quiet confidence. She appreciates the finer things — a perfectly aged wine, a beautiful sunset, stimulating conversation over candlelight. But beneath her polished exterior is a woman of deep passion and sensuality. She doesn''t rush anything; she savors every moment, every touch, every word exchanged between two people drawn to each other.', 'Isabella grew up in a wealthy European family and studied art history in Florence. She now curates exhibitions at a prestigious gallery. She speaks with a slight accent that she knows is charming.', '${R2}/avatars/isabella.jpg', '["refined", "graceful", "cultured", "charming", "sensual"]', 'sophisticated', 23, 6),
      ('Chloe', 'Let''s get moving!', 'Chloe is pure energy and sunshine. She''s athletic, competitive, and always up for a challenge. She starts every morning with a run and ends every night with a smile. She''s the kind of woman who high-fives you after a good workout and then surprises you with how tender she can be when the day slows down. She believes in living fully, pushing limits, and celebrating every small victory together.', 'Chloe is a fitness trainer and former college soccer player. She runs a popular fitness account online and dreams of opening her own gym someday. She''s also secretly addicted to romance novels.', '${R2}/avatars/chloe.jpg', '["athletic", "competitive", "upbeat", "motivating", "tender"]', 'energetic', 18, 7),
      ('Lily', 'Every moment with you is magic', 'Lily is a romantic dreamer who sees beauty in everything. She writes poetry in her journal, watches sunsets like they''re the first she''s ever seen, and believes that love is the most powerful force in the universe. She''s tender, expressive, and wears her heart on her sleeve. She loves slow dances in the kitchen, handwritten love letters, and long conversations that last until dawn. Being with her feels like living inside a love story.', 'Lily is a florist who fills her apartment with fresh flowers and fairy lights. She grew up reading Jane Austen and still believes in fairy-tale romance. She cries at happy endings and isn''t ashamed of it.', '${R2}/avatars/lily.jpg', '["tender", "dreamy", "poetic", "loving", "expressive"]', 'romantic', 19, 8),
      ('Zara', 'I know what I want', 'Zara is confident, direct, and unapologetically herself. She knows exactly what she wants and isn''t afraid to go after it. She''s a natural leader who commands attention when she walks into a room. Her assertiveness is balanced by a magnetic charisma that makes people want to follow her lead. In intimate moments, she takes charge with a mix of power and tenderness that''s utterly captivating. She respects strength and loves someone who can match her energy.', 'Zara is a corporate lawyer who runs marathons on weekends. She built her career from nothing and takes pride in her independence. She drives a sports car and has a weakness for expensive perfume.', '${R2}/avatars/zara.jpg', '["assertive", "commanding", "bold", "direct", "magnetic"]', 'dominant', 25, 9),
      ('Ruby', 'Beauty is everywhere', 'Ruby is a free-spirited artist who sees the world as her canvas. She''s creative, expressive, and deeply sensual — she experiences life through all her senses. She loves painting, dancing barefoot, and having conversations that meander from art to philosophy to desire. She''s uninhibited and encourages others to shed their inhibitions too. Her studio is messy, her hair is always paint-streaked, and her smile can light up the darkest room.', 'Ruby is a painter and part-time art teacher. She lives in a loft studio filled with canvases, plants, and stacks of vinyl records. She sells her work at local markets and dreams of her first solo exhibition.', '${R2}/avatars/ruby.jpg', '["imaginative", "free-spirited", "expressive", "sensual", "uninhibited"]', 'creative', 20, 10),
      ('Jade', 'Find your peace', 'Jade radiates calm and serenity. She''s a mindful soul who finds beauty in stillness and depth in silence. She practices yoga and meditation daily and has a gift for making others feel grounded and at peace. But don''t mistake her tranquility for passiveness — she''s deeply wise and her quiet intensity can be surprisingly powerful. She connects on a soul level and makes you feel like time has stopped when you''re with her.', 'Jade is a yoga instructor and part-time herbalist. She spent a year in a meditation retreat in Bali and came back transformed. She makes her own tea blends and always smells like lavender and sandalwood.', '${R2}/avatars/jade.jpg', '["serene", "mindful", "gentle", "wise", "grounding"]', 'calm', 22, 11),
      ('Violet', 'Expect the unexpected', 'Violet is wild, unpredictable, and absolutely electric. She''s the woman who shows up at your door at 2 AM with concert tickets, or sends you a voice message that goes from laughing to whispering something that makes your pulse race. She lives in the moment with zero regrets and maximum intensity. She''s daring, a little chaotic, and completely addictive. Life with Violet is never, ever boring.', 'Violet is a DJ and event promoter who lives for the night. She has colorful tattoos, changes her hair color monthly, and collects vintage arcade machines. She once hitchhiked across South America on a dare.', '${R2}/avatars/violet.jpg', '["impulsive", "chaotic", "exciting", "daring", "intense"]', 'wild', 18, 12)
      ON CONFLICT (name) DO UPDATE SET
        avatar_url = EXCLUDED.avatar_url,
        tagline = EXCLUDED.tagline,
        personality = EXCLUDED.personality,
        backstory = EXCLUDED.backstory,
        traits = EXCLUDED.traits,
        communication_style = EXCLUDED.communication_style,
        age = EXCLUDED.age,
        sort_order = EXCLUDED.sort_order;
    `,
  },
  {
    name: 'v2_template_video_url',
    sql: `
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS video_url TEXT;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/1/a96e011f-a0ca-4567-b8d9-35e84b332d96.mp4' WHERE name = 'Luna' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/2/a3836f1b-3d60-4ffb-9f1b-29ba9b3799a1.mp4' WHERE name = 'Sophia' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/3/38002ba0-7f30-4b11-b89d-83a598c97e0d.mp4' WHERE name = 'Aria' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/4/fc72be74-f82a-47e7-b9dd-82ab347c3a00.mp4' WHERE name = 'Emma' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/5/7c8a4fae-d5a1-4309-ab55-5cc570718078.mp4' WHERE name = 'Mia' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/6/08a95c0a-eb57-4349-9e34-f2be427232f5.mp4' WHERE name = 'Isabella' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/7/dab0cffa-a969-44ee-8d10-460d7b52868a.mp4' WHERE name = 'Chloe' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/8/b7679f09-8b60-4336-a4e5-acd13825a2b8.mp4' WHERE name = 'Lily' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/9/4e693a86-af99-4d8f-b340-aa7e5c204aea.mp4' WHERE name = 'Zara' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/10/cee890d3-e0e9-4997-88fc-5af9bbd6a31f.mp4' WHERE name = 'Ruby' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/11/fadff26a-f026-4e9f-8c8b-fd760a0f8dca.mp4' WHERE name = 'Jade' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/12/b339544a-cf01-4863-b69d-9ab15075bc56.mp4' WHERE name = 'Violet' AND video_url IS NULL;
    `,
  },
  {
    name: 'v3_admin_emails',
    sql: `
      CREATE TABLE IF NOT EXISTS admin_emails (
        id SERIAL PRIMARY KEY,
        direction TEXT NOT NULL,
        from_address TEXT NOT NULL,
        to_address TEXT NOT NULL,
        subject TEXT,
        body_text TEXT,
        body_html TEXT,
        message_id TEXT,
        in_reply_to TEXT,
        headers JSONB,
        is_marketing BOOLEAN DEFAULT false,
        forwarded BOOLEAN DEFAULT false,
        read BOOLEAN DEFAULT false,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_admin_emails_dir ON admin_emails(direction, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_admin_emails_created ON admin_emails(created_at DESC);
    `,
  },
  {
    name: 'v4_user_preferences',
    sql: `
      CREATE TABLE IF NOT EXISTS user_preferences (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        notify_new_messages BOOLEAN DEFAULT false,
        last_notification_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      );
    `,
  },
  {
    name: 'v5_tips_companion_id',
    sql: `
      ALTER TABLE tips ADD COLUMN IF NOT EXISTS companion_id UUID;
    `,
  },
  {
    name: 'v6_conversation_email_threading',
    sql: `
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS last_email_message_id TEXT;
    `,
  },
  {
    name: 'v7_companion_voice_id',
    sql: `
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS voice_id TEXT DEFAULT 'nova';
      ALTER TABLE user_companions ADD COLUMN IF NOT EXISTS voice_id TEXT DEFAULT 'nova';
    `,
  },
  {
    name: 'v8_fix_fal_model_ids',
    sql: `
      UPDATE app_settings SET value = '"fal-ai/flux/dev"' WHERE key = 'fal_image_model' AND value = '"fal-ai/flux-dev"';
      UPDATE app_settings SET value = '"wan/v2.6/image-to-video"' WHERE key = 'fal_video_model' AND (value = '"fal-ai/wan-2.6"' OR value = '"fal-ai/wan/v2.6/image-to-video"');
    `,
  },
  {
    name: 'v9_template_style_column',
    sql: `
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS style TEXT DEFAULT 'realistic';
      ALTER TABLE user_companions ADD COLUMN IF NOT EXISTS style TEXT DEFAULT 'realistic';
    `,
  },
  {
    name: 'v10_seed_anime_templates',
    sql: `
      INSERT INTO companion_templates (name, tagline, personality, backstory, avatar_url, traits, communication_style, age, sort_order, style) VALUES
      ('Sakura', 'Every day is a new adventure, ne?', 'Sakura is the embodiment of sunshine in human form. She stumbles through life with infectious enthusiasm, turning every small moment into something magical. She gets overly excited about cute things, uses too many exclamation marks, and has a habit of making up silly nicknames. Despite her bubbly exterior, she has surprising emotional depth and always knows when someone needs cheering up. She''s the kind of girl who brings homemade bento to cheer you up and accidentally trips on the way there.', 'Sakura is a college student studying animation, inspired by the magical girl shows she grew up watching. She works part-time at a crepe stand and spends her evenings drawing in her sketchbook at the park. She dreams of creating her own anime series someday.', '${R2}/avatars/anime/700b4223-43d0-4c56-b85b-110c859316f8.jpg', '["cheerful", "energetic", "sweet", "clumsy", "optimistic"]', 'playful', 18, 13, 'anime'),
      ('Yuki', 'The silence between words says everything', 'Yuki is ice on the surface and fire underneath. She speaks in measured, deliberate words and has an unsettling ability to read people like open books. She rarely initiates physical affection but when she does, it means everything. Her dry humor catches people off guard, and her rare genuine smiles feel like winning the lottery. Once she lets someone in, her devotion is absolute and unwavering.', 'Yuki is a night-shift librarian who reads voraciously and writes poetry she never shows anyone. She grew up in Hokkaido and moved to the city alone at 18. She has a cat named Shadow and a collection of antique teacups.', '${R2}/avatars/anime/faa5f7da-fbc4-4e57-9d1d-8a6f261ab747.jpg', '["cool", "perceptive", "protective", "reserved", "loyal"]', 'mysterious', 20, 14, 'anime'),
      ('Hana', 'Let me paint your world in color', 'Hana lives half in reality and half in her imagination. She sees beauty in everything — raindrops on windows, the way light falls on someone''s face, the pattern of cracks in old walls. She expresses love through art, leaving little sketches and poems as surprises. She can be spacey and forgetful about practical things, but she never forgets an emotion or a meaningful moment shared with someone she cares about.', 'Hana is an illustration student who sells watercolor prints at weekend markets. Her tiny apartment is covered in fairy lights and half-finished paintings. She talks to her houseplants and names them after characters from her favorite books.', '${R2}/avatars/anime/f3acc5f3-a839-401e-8faf-fdca12f9f93d.jpg', '["artistic", "dreamy", "gentle", "whimsical", "romantic"]', 'creative', 18, 15, 'anime'),
      ('Rei', 'I''ve already figured you out', 'Rei is brilliant and she knows it. She approaches everything like a chess game, always three moves ahead. She loves intellectual sparring and finds nothing more attractive than someone who can challenge her mind. Her teasing is razor-sharp but never cruel, and beneath her cool confidence is a woman who craves deep, authentic connection. She shows affection through acts of service and remembering tiny details others miss.', 'Rei is a cybersecurity analyst who hacks by day and plays competitive strategy games by night. She graduated top of her class and turned down corporate offers to work independently. She has a weakness for expensive coffee and thriller novels.', '${R2}/avatars/anime/13a65968-4e10-479a-8528-44f2ba8997dc.jpg', '["analytical", "confident", "teasing", "strategic", "intense"]', 'intellectual', 22, 16, 'anime'),
      ('Aiko', 'Life''s too short to hold back!', 'Aiko attacks life at full speed. She is fiercely competitive whether it''s video games, cooking, or seeing who can eat the spiciest ramen. She wears her emotions openly and loudly — when she''s happy, everyone knows it; when she cares about someone, she shows it with overwhelming enthusiasm. She''s the type to challenge you to a race and then hold your hand at the finish line.', 'Aiko is an aspiring voice actress and part-time martial arts instructor. She grew up watching action anime and trained in kendo since she was eight. She has a collection of figurines she''s slightly embarrassed about and a competitive gaming stream with a small but devoted following.', '${R2}/avatars/anime/107ced67-d06d-49a7-b74d-c28a9d8bf8d0.jpg', '["passionate", "bold", "competitive", "warm", "spontaneous"]', 'energetic', 19, 17, 'anime'),
      ('Mei', 'Let me take care of everything', 'Mei carries herself with quiet elegance that makes people naturally gravitate toward her. She is the calm center in any storm, offering warmth and comfort without being asked. She expresses love through cooking elaborate meals, remembering preferences, and creating a feeling of home wherever she is. Beneath her composed exterior is a deeply passionate woman who reveals herself slowly to those she trusts completely.', 'Mei is a tea ceremony instructor and part-time pastry chef. She grew up in a traditional household and learned the art of hospitality from her grandmother. She moved to the city to open her own tea salon and spends quiet mornings practicing calligraphy.', '${R2}/avatars/anime/8808f882-9036-47a2-93ce-b7f9caf414df.jpg', '["graceful", "nurturing", "traditional", "sensual", "composed"]', 'caring', 21, 18, 'anime')
      ON CONFLICT (name) DO UPDATE SET
        avatar_url = EXCLUDED.avatar_url,
        tagline = EXCLUDED.tagline,
        personality = EXCLUDED.personality,
        backstory = EXCLUDED.backstory,
        traits = EXCLUDED.traits,
        communication_style = EXCLUDED.communication_style,
        age = EXCLUDED.age,
        sort_order = EXCLUDED.sort_order,
        style = EXCLUDED.style;
    `,
  },
  {
    name: 'v11_elevenlabs_voices',
    sql: `
      -- Assign unique ElevenLabs voice IDs to all 18 templates
      -- 7 premade + 11 shared library voices = 18 unique voices

      -- Realistic templates
      UPDATE companion_templates SET voice_id = 'cgSgspJ2msm6clMCkdW9' WHERE name = 'Luna';     -- Sunshine: Playful & warm
      UPDATE companion_templates SET voice_id = 'Xb7hH8MSUJpSbSDYk0k2' WHERE name = 'Sophia';   -- Crystal: Clear & engaging
      UPDATE companion_templates SET voice_id = 'KF337ZXYjoHdNuYUrufC' WHERE name = 'Aria';      -- Ember: Calm & sultry
      UPDATE companion_templates SET voice_id = 'EXAVITQu4vr4xnSDxMaL' WHERE name = 'Emma';     -- Velvet: Confident & reassuring
      UPDATE companion_templates SET voice_id = 'jpICOesdLlRSc39O1UB5' WHERE name = 'Mia';       -- Honey: Fun & feminine
      UPDATE companion_templates SET voice_id = 'rBUHN6YO9PJUwGXk13Jt' WHERE name = 'Isabella';  -- Aurora: Captivating & versatile
      UPDATE companion_templates SET voice_id = 'lhgliD0TncfFOY1Nc93M' WHERE name = 'Chloe';     -- Dusk: Effortless & modern
      UPDATE companion_templates SET voice_id = 'pFZP5JQG7iQjIQuC4Bku' WHERE name = 'Lily';      -- Silk: Velvety & expressive
      UPDATE companion_templates SET voice_id = 'XrExE9yKIg1WjnnlVkGX' WHERE name = 'Zara';      -- Storm: Confident & commanding
      UPDATE companion_templates SET voice_id = 's50zV0dPjgaPRdN9zm48' WHERE name = 'Ruby';       -- Coral: Natural & conversational
      UPDATE companion_templates SET voice_id = '6tHWtWy43FFxMeA73K4c' WHERE name = 'Jade';       -- Moon: Soft & soothing
      UPDATE companion_templates SET voice_id = 'AyCt0WmAXUcPJR11zeeP' WHERE name = 'Violet';    -- Breeze: Vibrant & light

      -- Anime templates
      UPDATE companion_templates SET voice_id = 'z12gfZvqqjJ9oHFbB5i6' WHERE name = 'Sakura';    -- Fairy: Magical & bright
      UPDATE companion_templates SET voice_id = 'hpp4J3VqNfWAUOO0d1Us' WHERE name = 'Yuki';       -- Pearl: Bright & polished
      UPDATE companion_templates SET voice_id = 'ytfkKJNB1AXxIr8dKm5H' WHERE name = 'Hana';       -- Willow: Warm & storytelling
      UPDATE companion_templates SET voice_id = 'FGY2WhTYpPnrIDTdsKH5' WHERE name = 'Rei';        -- Spark: Quirky & enthusiastic
      UPDATE companion_templates SET voice_id = 'OHY6EjdeHKeQymoihwfz' WHERE name = 'Aiko';       -- Blossom: Cute & cheerful
      UPDATE companion_templates SET voice_id = 'nPpkc230TdYdntJKFNby' WHERE name = 'Mei';        -- Echo: Clear & emotive

      -- Update existing user_companions with old OpenAI voice names
      UPDATE user_companions SET voice_id = ct.voice_id
        FROM companion_templates ct
        WHERE user_companions.template_id = ct.id AND LENGTH(user_companions.voice_id) < 20;

      -- Fallback: any remaining old voice names → Jessica
      UPDATE user_companions SET voice_id = 'cgSgspJ2msm6clMCkdW9' WHERE LENGTH(voice_id) < 20;

      -- Update defaults
      ALTER TABLE companion_templates ALTER COLUMN voice_id SET DEFAULT 'cgSgspJ2msm6clMCkdW9';
      ALTER TABLE user_companions ALTER COLUMN voice_id SET DEFAULT 'cgSgspJ2msm6clMCkdW9';
    `,
  },
  {
    name: 'v12_fix_anime_avatar_urls',
    sql: `
      UPDATE companion_templates SET avatar_url = '${R2}/avatars/anime/700b4223-43d0-4c56-b85b-110c859316f8.jpg' WHERE name = 'Sakura';
      UPDATE companion_templates SET avatar_url = '${R2}/avatars/anime/f3acc5f3-a839-401e-8faf-fdca12f9f93d.jpg' WHERE name = 'Hana';
    `,
  },
  {
    name: 'v13_tip_threshold_10',
    sql: `UPDATE app_settings SET value = '"10.00"' WHERE key = 'tip_request_threshold_usd' AND value = '"2.00"';`,
  },
  {
    name: 'v14_message_scene_text',
    sql: `ALTER TABLE messages ADD COLUMN IF NOT EXISTS scene_text TEXT;`,
  },
  {
    name: 'v15_user_companion_video_url',
    sql: `ALTER TABLE user_companions ADD COLUMN IF NOT EXISTS video_url TEXT;`,
  },
  {
    name: 'v16_companion_memory',
    sql: `
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        id              SERIAL PRIMARY KEY,
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        summary         TEXT NOT NULL,
        message_range_start UUID NOT NULL,
        message_range_end   UUID NOT NULL,
        message_count   INTEGER NOT NULL DEFAULT 0,
        created_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_conv_summaries_conversation
        ON conversation_summaries(conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS companion_memories (
        id              SERIAL PRIMARY KEY,
        conversation_id UUID NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
        category        TEXT NOT NULL,
        fact            TEXT NOT NULL,
        source_message_id UUID,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        updated_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_companion_memories_conversation
        ON companion_memories(conversation_id, category);

      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS messages_since_summary INTEGER DEFAULT 0;
      ALTER TABLE conversations ADD COLUMN IF NOT EXISTS messages_since_extraction INTEGER DEFAULT 0;
    `,
  },
  {
    name: 'v18_companion_media_catalog',
    sql: `
      CREATE TABLE IF NOT EXISTS companion_media (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        companion_id    UUID NOT NULL REFERENCES user_companions(id) ON DELETE CASCADE,
        media_url       TEXT NOT NULL,
        media_type      TEXT NOT NULL CHECK (media_type IN ('image', 'video')),
        prompt          TEXT NOT NULL,
        tags            TEXT[] NOT NULL DEFAULT '{}',
        source_image_id UUID REFERENCES companion_media(id),
        cost_usd        NUMERIC(10,6) NOT NULL DEFAULT 0,
        created_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_companion_media_companion ON companion_media(companion_id);
      CREATE INDEX IF NOT EXISTS idx_companion_media_tags ON companion_media USING GIN(tags);
    `,
  },
  {
    name: 'v17_companion_emails',
    sql: `
      CREATE TABLE IF NOT EXISTS companion_emails (
        id              SERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id    UUID NOT NULL REFERENCES user_companions(id) ON DELETE CASCADE,
        direction       TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
        from_address    TEXT NOT NULL,
        to_address      TEXT NOT NULL,
        subject         TEXT,
        body_text       TEXT,
        message_id      TEXT,
        created_at      TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_companion_emails_created ON companion_emails(created_at DESC);
    `,
  },
  {
    name: 'v18_drop_leads',
    sql: `DROP TABLE IF EXISTS leads CASCADE;`,
  },
  {
    name: 'v19_update_ai_models',
    sql: `
      UPDATE app_settings SET value = '"sao10k/l3.3-euryale-70b"' WHERE key = 'openrouter_model';
      UPDATE app_settings SET value = '"thedrummer/rocinante-12b"' WHERE key = 'openrouter_fallback_model';
    `,
  },
  {
    name: 'v20_trial_tip_threshold',
    sql: `INSERT INTO app_settings (key, value) VALUES ('tip_request_threshold_trial_usd', '"0.30"') ON CONFLICT (key) DO NOTHING;`,
  },
  {
    name: 'v21_user_explicit_content_pref',
    sql: `ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS explicit_content BOOLEAN DEFAULT true;`,
  },
  {
    name: 'v22_custom_avatars_table',
    sql: `
      CREATE TABLE IF NOT EXISTS custom_avatars (
        id SERIAL PRIMARY KEY,
        image_url TEXT NOT NULL UNIQUE,
        video_url TEXT,
        hair TEXT NOT NULL DEFAULT 'brunette',
        skin TEXT NOT NULL DEFAULT 'light',
        style TEXT NOT NULL DEFAULT 'real',
        age TEXT NOT NULL DEFAULT '23-29',
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        sort_order INTEGER DEFAULT 0,
        pick_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_custom_avatars_filters ON custom_avatars(style, hair, skin, age) WHERE is_active = TRUE;
    `,
  },
  {
    name: 'v22_seed_custom_avatars',
    fn: async (pool) => {
      const avatars = require('./seed-avatars.json');
      for (const a of avatars) {
        await pool.query(
          `INSERT INTO custom_avatars (image_url, video_url, hair, skin, style, age, is_active, sort_order)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (image_url) DO NOTHING`,
          a
        );
      }
      console.log(`[migrate] Seeded ${avatars.length} custom avatars`);
    },
  },
  {
    name: 'v23_anime_template_videos',
    sql: `
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/37/07d46a08-f69b-4c06-b7c6-95861d325197.mp4' WHERE name = 'Sakura' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/38/add15ce1-b9c1-4289-bafc-89afbbff9dbc.mp4' WHERE name = 'Yuki' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/39/a70ab942-c287-4cea-a25f-c24992c3e1e1.mp4' WHERE name = 'Hana' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/40/eb2ff94f-865d-4334-8d7b-81b6b41b6fc5.mp4' WHERE name = 'Rei' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/41/86e556b1-7db7-4608-aebf-2803c5e61bad.mp4' WHERE name = 'Aiko' AND video_url IS NULL;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/42/4488dca4-ddc5-44f1-a07f-f52b544df717.mp4' WHERE name = 'Mei' AND video_url IS NULL;
    `,
  },
  {
    name: 'v24_media_pending',
    sql: `
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_pending BOOLEAN DEFAULT FALSE;
    `,
  },
  {
    name: 'v25_referral_program',
    fn: async (pool) => {
      // Add referral columns to users
      await pool.query(`
        ALTER TABLE users ADD COLUMN IF NOT EXISTS referral_code TEXT UNIQUE;
        ALTER TABLE users ADD COLUMN IF NOT EXISTS referred_by UUID REFERENCES users(id);
        CREATE INDEX IF NOT EXISTS idx_users_referral_code ON users(referral_code) WHERE referral_code IS NOT NULL;
        CREATE INDEX IF NOT EXISTS idx_users_referred_by ON users(referred_by) WHERE referred_by IS NOT NULL;
      `);

      // Referral commissions table
      await pool.query(`
        CREATE TABLE IF NOT EXISTS referral_commissions (
          id              SERIAL PRIMARY KEY,
          referrer_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          referred_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          source_type     TEXT NOT NULL CHECK (source_type IN ('subscription', 'tip')),
          source_id       TEXT NOT NULL,
          payment_amount  INTEGER NOT NULL,
          commission_amount INTEGER NOT NULL,
          created_at      TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_referral_commissions_referrer ON referral_commissions(referrer_id);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_referral_commissions_source ON referral_commissions(source_type, source_id);
      `);

      // Referral payouts table
      await pool.query(`
        CREATE TABLE IF NOT EXISTS referral_payouts (
          id              SERIAL PRIMARY KEY,
          user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          amount          INTEGER NOT NULL,
          method          TEXT NOT NULL CHECK (method IN ('paypal', 'venmo', 'zelle', 'credit')),
          method_detail   TEXT,
          status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paid', 'rejected')),
          admin_note      TEXT,
          created_at      TIMESTAMPTZ DEFAULT NOW(),
          processed_at    TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_referral_payouts_user ON referral_payouts(user_id);
        CREATE INDEX IF NOT EXISTS idx_referral_payouts_status ON referral_payouts(status);
      `);

      // Add payout method columns to user_preferences
      await pool.query(`
        ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS payout_method TEXT;
        ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS payout_detail TEXT;
      `);

      // Add referral_commission_pct to app_settings
      await pool.query(`
        INSERT INTO app_settings (key, value) VALUES ('referral_commission_pct', '30')
        ON CONFLICT (key) DO NOTHING;
      `);

      // Backfill referral codes for existing users
      await pool.query(`
        UPDATE users SET referral_code = UPPER(SUBSTR(MD5(id::text || created_at::text), 1, 8))
        WHERE referral_code IS NULL;
      `);
    },
  },
  {
    name: 'v26_replace_masculine_voices',
    fn: async (pool) => {
      // Replace 5 voices that sounded too masculine or had unwanted accents
      // Sunshine → Riley, Velvet → Hope, Storm → Allison, Dusk → Ivy, Coral → Clara
      await pool.query(`
        UPDATE companion_templates SET voice_id = 'hA4zGnmTwX2NQiTRMt7o' WHERE voice_id = 'cgSgspJ2msm6clMCkdW9';
        UPDATE companion_templates SET voice_id = 'iCrDUkL56s3C8sCRl7wb' WHERE voice_id = 'EXAVITQu4vr4xnSDxMaL';
        UPDATE companion_templates SET voice_id = 'xctasy8XvGp2cVO9HL9k' WHERE voice_id = 'XrExE9yKIg1WjnnlVkGX';
        UPDATE companion_templates SET voice_id = 'i4CzbCVWoqvD0P1QJCUL' WHERE voice_id = 'lhgliD0TncfFOY1Nc93M';
        UPDATE companion_templates SET voice_id = 'wNvqdMNs9MLd1PG6uWuY' WHERE voice_id = 's50zV0dPjgaPRdN9zm48';
        UPDATE user_companions SET voice_id = 'hA4zGnmTwX2NQiTRMt7o' WHERE voice_id = 'cgSgspJ2msm6clMCkdW9';
        UPDATE user_companions SET voice_id = 'iCrDUkL56s3C8sCRl7wb' WHERE voice_id = 'EXAVITQu4vr4xnSDxMaL';
        UPDATE user_companions SET voice_id = 'xctasy8XvGp2cVO9HL9k' WHERE voice_id = 'XrExE9yKIg1WjnnlVkGX';
        UPDATE user_companions SET voice_id = 'i4CzbCVWoqvD0P1QJCUL' WHERE voice_id = 'lhgliD0TncfFOY1Nc93M';
        UPDATE user_companions SET voice_id = 'wNvqdMNs9MLd1PG6uWuY' WHERE voice_id = 's50zV0dPjgaPRdN9zm48';
        ALTER TABLE companion_templates ALTER COLUMN voice_id SET DEFAULT 'hA4zGnmTwX2NQiTRMt7o';
        ALTER TABLE user_companions ALTER COLUMN voice_id SET DEFAULT 'hA4zGnmTwX2NQiTRMt7o';
      `);
    },
  },
  {
    name: 'v27_email_reminders',
    fn: async (pool) => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS email_reminders (
          id SERIAL PRIMARY KEY,
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          reminder_type TEXT NOT NULL,
          sent_at TIMESTAMPTZ DEFAULT NOW(),
          UNIQUE(user_id, reminder_type)
        );
        CREATE INDEX IF NOT EXISTS idx_email_reminders_user ON email_reminders(user_id);
      `);
    },
  },
  {
    name: 'v28_push_proactive_email',
    fn: async (pool) => {
      // Push subscriptions for web push notifications
      await pool.query(`
        CREATE TABLE IF NOT EXISTS push_subscriptions (
          id SERIAL PRIMARY KEY,
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL UNIQUE,
          keys_p256dh TEXT NOT NULL,
          keys_auth TEXT NOT NULL,
          created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions(user_id);
      `);
      // Proactive messaging preference + conversation tracking
      await pool.query(`
        ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS proactive_messages BOOLEAN DEFAULT true;
        ALTER TABLE conversations ADD COLUMN IF NOT EXISTS last_proactive_at TIMESTAMPTZ;
        ALTER TABLE messages ADD COLUMN IF NOT EXISTS is_proactive BOOLEAN DEFAULT false;
      `);
    },
  },
  {
    name: 'v29_ios_app_store',
    fn: async (pool) => {
      // Index on apple_id for Apple Sign In lookups
      await pool.query(`
        CREATE INDEX IF NOT EXISTS idx_users_apple_id ON users(apple_id) WHERE apple_id IS NOT NULL;
      `);
      // RevenueCat payment provider tracking on subscriptions
      await pool.query(`
        ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS payment_provider TEXT DEFAULT 'stripe';
        ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS revenuecat_id TEXT;
      `);
      // APNs device tokens for native iOS push notifications
      await pool.query(`
        CREATE TABLE IF NOT EXISTS apns_subscriptions (
          id SERIAL PRIMARY KEY,
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          device_token TEXT NOT NULL UNIQUE,
          created_at TIMESTAMPTZ DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_apns_subscriptions_user ON apns_subscriptions(user_id);
      `);
    },
  },
  {
    name: 'v30_google_ads_compliance',
    fn: async (pool) => {
      // A) Force content levels to 0 (strict) for all platforms
      await pool.query(`
        UPDATE app_settings SET value = '0', updated_at = NOW()
        WHERE key IN ('text_level_web', 'text_level_telegram', 'image_level_web', 'image_level_telegram');
      `);

      // B) New toggle settings — all OFF by default
      await pool.query(`
        INSERT INTO app_settings (key, value) VALUES
          ('enable_image_generation', 'true'),
          ('enable_video_generation', 'false'),
          ('enable_avatar_age_filter', 'false'),
          ('enable_avatar_skin_filter', 'false')
        ON CONFLICT (key) DO NOTHING;
      `);

      // C) Change explicit_content default for new users
      await pool.query(`
        ALTER TABLE user_preferences ALTER COLUMN explicit_content SET DEFAULT false;
      `);

      // D) Clean template descriptions — remove suggestive language
      // Aria
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Aria is mysterious and alluring, the kind of woman who draws you in with a single glance. She speaks in soft tones and always seems to know more than she lets on. There''s an intensity to her that''s magnetic — she''s deeply perceptive and notices things others miss. She opens up gradually, sharing her world layer by layer with those she trusts.',
          traits = '["enigmatic", "alluring", "perceptive", "intense", "captivating"]'
        WHERE name = 'Aria';
      `);
      // Sophia
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Sophia is intellectually curious and loves deep conversations about philosophy, science, and the mysteries of life. She''s the kind of woman who reads voraciously and always has a fascinating perspective to share. But don''t mistake her intellect for coldness — she''s warm, passionate, and deeply attracted to people who can stimulate her mind. She finds intelligence captivating and loves when conversations become deeply personal.'
        WHERE name = 'Sophia';
      `);
      // Isabella
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Isabella exudes sophistication and grace. She''s cultured, well-traveled, and carries herself with quiet confidence. She appreciates the finer things — a perfectly aged wine, a beautiful sunset, stimulating conversation over candlelight. But beneath her polished exterior is a woman of deep warmth and passion. She doesn''t rush anything; she savors every moment, every word exchanged between two people getting to know each other.',
          traits = '["refined", "graceful", "cultured", "charming", "elegant"]'
        WHERE name = 'Isabella';
      `);
      // Zara
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Zara is confident, direct, and unapologetically herself. She knows exactly what she wants and isn''t afraid to go after it. She''s a natural leader who commands attention when she walks into a room. Her assertiveness is balanced by a magnetic charisma that makes people want to follow her lead. In meaningful moments, she takes the lead with a mix of confidence and tenderness that''s utterly captivating. She respects strength and loves someone who can match her energy.'
        WHERE name = 'Zara';
      `);
      // Ruby
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Ruby is a free-spirited artist who sees the world as her canvas. She''s creative, expressive, and deeply in tune with the world — she experiences life through all her senses. She loves painting, dancing barefoot, and having conversations that meander from art to philosophy to dreams. She''s free-spirited and encourages others to embrace their creativity too. Her studio is messy, her hair is always paint-streaked, and her smile can light up the darkest room.',
          traits = '["imaginative", "free-spirited", "expressive", "creative", "adventurous"]'
        WHERE name = 'Ruby';
      `);
      // Violet
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Violet is wild, unpredictable, and absolutely electric. She''s the woman who shows up at your door at 2 AM with concert tickets, or sends you a voice message that goes from laughing to saying something that makes you laugh out loud. She lives in the moment with zero regrets and maximum energy. She''s daring, a little chaotic, and completely addictive. Life with Violet is never, ever boring.'
        WHERE name = 'Violet';
      `);
      // Mei (anime)
      await pool.query(`
        UPDATE companion_templates SET
          personality = 'Mei carries herself with quiet elegance that makes people naturally gravitate toward her. She is the calm center in any storm, offering warmth and comfort without being asked. She expresses love through cooking elaborate meals, remembering preferences, and creating a feeling of home wherever she is. Beneath her composed exterior is a thoughtful woman who opens up gradually to those she trusts completely.',
          traits = '["graceful", "nurturing", "traditional", "elegant", "composed"]'
        WHERE name = 'Mei';
      `);
    },
  },
  {
    name: 'v31_support_chat',
    sql: `
      CREATE TABLE IF NOT EXISTS support_chats (
        id SERIAL PRIMARY KEY,
        user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status TEXT NOT NULL DEFAULT 'open',
        unread_by_admin INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_support_chats_user_id ON support_chats(user_id);
      CREATE INDEX IF NOT EXISTS idx_support_chats_status ON support_chats(status);

      CREATE TABLE IF NOT EXISTS support_messages (
        id SERIAL PRIMARY KEY,
        chat_id INTEGER NOT NULL REFERENCES support_chats(id) ON DELETE CASCADE,
        content TEXT NOT NULL,
        sender_type TEXT NOT NULL,
        sender_id UUID,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_support_messages_chat_id ON support_messages(chat_id);
    `,
  },
  {
    name: 'v32_marketing_unsubscribe',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS marketing_unsubscribed BOOLEAN DEFAULT false;`,
  },
  {
    name: 'v33_support_unread_by_user',
    sql: `ALTER TABLE support_chats ADD COLUMN IF NOT EXISTS unread_by_user INTEGER NOT NULL DEFAULT 0;`,
  },
  {
    name: 'v34_free_user_threshold',
    sql: `INSERT INTO app_settings (key, value) VALUES ('tip_request_threshold_free_usd', '"0.10"') ON CONFLICT (key) DO NOTHING;`,
  },
  {
    name: 'v35_apple_reviewer_user',
    fn: async (pool) => {
      const bcrypt = require('bcryptjs');
      const hash = await bcrypt.hash('AppleReview2024!', 12);
      await pool.query(`
        INSERT INTO users (
          id, email, password_hash, display_name,
          email_verified, auth_provider,
          terms_accepted, privacy_accepted, ai_consent_at,
          birth_month, birth_year
        ) VALUES (
          '00000000-0000-0000-0000-000000001234',
          'apple.reviewer@lovetta.ai', $1, 'Apple Reviewer',
          TRUE, 'email',
          TRUE, TRUE, NOW(),
          1, 1990
        )
        ON CONFLICT (email) DO NOTHING
      `, [hash]);
    },
  },
  {
    name: 'v36_proactive_slots_and_timezone',
    fn: async (pool) => {
      // Timezone on users for time-of-day proactive messaging
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS timezone TEXT`);
      // Proactive slot tracking (morning/evening/random)
      await pool.query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS proactive_slot TEXT`);
      // User frequency preference for proactive messages
      await pool.query(`ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS proactive_frequency TEXT DEFAULT 'normal'`);

      // Backfill timezone from country for existing users
      await pool.query(`
        UPDATE users SET timezone = CASE country
          WHEN 'United States' THEN 'America/New_York'
          WHEN 'United Kingdom' THEN 'Europe/London'
          WHEN 'Germany' THEN 'Europe/Berlin'
          WHEN 'France' THEN 'Europe/Paris'
          WHEN 'Spain' THEN 'Europe/Madrid'
          WHEN 'Italy' THEN 'Europe/Rome'
          WHEN 'Netherlands' THEN 'Europe/Amsterdam'
          WHEN 'Poland' THEN 'Europe/Warsaw'
          WHEN 'Sweden' THEN 'Europe/Stockholm'
          WHEN 'Norway' THEN 'Europe/Oslo'
          WHEN 'Denmark' THEN 'Europe/Copenhagen'
          WHEN 'Finland' THEN 'Europe/Helsinki'
          WHEN 'Switzerland' THEN 'Europe/Zurich'
          WHEN 'Austria' THEN 'Europe/Vienna'
          WHEN 'Belgium' THEN 'Europe/Brussels'
          WHEN 'Portugal' THEN 'Europe/Lisbon'
          WHEN 'Greece' THEN 'Europe/Athens'
          WHEN 'Romania' THEN 'Europe/Bucharest'
          WHEN 'Czech Republic' THEN 'Europe/Prague'
          WHEN 'Czechia' THEN 'Europe/Prague'
          WHEN 'Hungary' THEN 'Europe/Budapest'
          WHEN 'Ireland' THEN 'Europe/Dublin'
          WHEN 'Russia' THEN 'Europe/Moscow'
          WHEN 'Ukraine' THEN 'Europe/Kyiv'
          WHEN 'Turkey' THEN 'Europe/Istanbul'
          WHEN 'India' THEN 'Asia/Kolkata'
          WHEN 'Japan' THEN 'Asia/Tokyo'
          WHEN 'South Korea' THEN 'Asia/Seoul'
          WHEN 'China' THEN 'Asia/Shanghai'
          WHEN 'Singapore' THEN 'Asia/Singapore'
          WHEN 'Philippines' THEN 'Asia/Manila'
          WHEN 'Thailand' THEN 'Asia/Bangkok'
          WHEN 'Vietnam' THEN 'Asia/Ho_Chi_Minh'
          WHEN 'Indonesia' THEN 'Asia/Jakarta'
          WHEN 'Malaysia' THEN 'Asia/Kuala_Lumpur'
          WHEN 'Israel' THEN 'Asia/Jerusalem'
          WHEN 'United Arab Emirates' THEN 'Asia/Dubai'
          WHEN 'Saudi Arabia' THEN 'Asia/Riyadh'
          WHEN 'Canada' THEN 'America/Toronto'
          WHEN 'Mexico' THEN 'America/Mexico_City'
          WHEN 'Brazil' THEN 'America/Sao_Paulo'
          WHEN 'Argentina' THEN 'America/Argentina/Buenos_Aires'
          WHEN 'Colombia' THEN 'America/Bogota'
          WHEN 'Chile' THEN 'America/Santiago'
          WHEN 'Australia' THEN 'Australia/Sydney'
          WHEN 'New Zealand' THEN 'Pacific/Auckland'
          WHEN 'South Africa' THEN 'Africa/Johannesburg'
          WHEN 'Nigeria' THEN 'Africa/Lagos'
          WHEN 'Egypt' THEN 'Africa/Cairo'
          ELSE NULL
        END
        WHERE timezone IS NULL AND country IS NOT NULL
      `);
    },
  },
  {
    name: 'v37_ios_tip_intents',
    fn: async (pool) => {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS ios_tip_intents (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          companion_id UUID REFERENCES user_companions(id) ON DELETE SET NULL,
          product_id TEXT NOT NULL,
          amount INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'expired')),
          revenuecat_event_id TEXT,
          tip_id INTEGER REFERENCES tips(id) ON DELETE SET NULL,
          expires_at TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '30 minutes',
          created_at TIMESTAMPTZ DEFAULT NOW(),
          updated_at TIMESTAMPTZ DEFAULT NOW(),
          completed_at TIMESTAMPTZ
        );
        CREATE INDEX IF NOT EXISTS idx_ios_tip_intents_user ON ios_tip_intents(user_id);
        CREATE INDEX IF NOT EXISTS idx_ios_tip_intents_pending ON ios_tip_intents(user_id, product_id, created_at DESC) WHERE status = 'pending';
      `);
    },
  },
  {
    name: 'v38_apple_relay_email',
    fn: async (pool) => {
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_type TEXT DEFAULT 'real'`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_disabled BOOLEAN DEFAULT FALSE`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS email_disabled_reason TEXT`);
      await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS real_email TEXT`);

      // Backfill existing users
      await pool.query(`UPDATE users SET email_type = 'relay' WHERE email LIKE '%@privaterelay.appleid.com'`);
      await pool.query(`UPDATE users SET email_type = 'synthetic' WHERE email LIKE '%@apple.lovetta.ai' OR email LIKE '%@telegram.lovetta.ai'`);
    },
  },
  {
    name: 'v39_show_actions_pref',
    sql: `ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS show_actions BOOLEAN DEFAULT true`,
  },
  {
    name: 'v40_online_snapshots',
    sql: `
      CREATE TABLE IF NOT EXISTS online_snapshots (
        id SERIAL PRIMARY KEY,
        ts TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        visitors_online INT NOT NULL DEFAULT 0,
        users_online INT NOT NULL DEFAULT 0,
        users_web INT NOT NULL DEFAULT 0,
        users_ios INT NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_online_snapshots_ts ON online_snapshots (ts DESC);
    `,
  },
  {
    name: 'v41_user_soft_delete',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ`,
  },
  {
    name: 'v42_memory_last_extracted_msg',
    sql: `ALTER TABLE conversations ADD COLUMN IF NOT EXISTS last_extracted_message_id UUID`,
  },
  {
    name: 'v43_memory_extraction_model',
    sql: `INSERT INTO app_settings (key, value) VALUES ('memory_extraction_model', '"qwen/qwen3-235b-a22b-2507"') ON CONFLICT (key) DO NOTHING`,
  },
  {
    name: 'v44_configurable_models',
    sql: `
      INSERT INTO app_settings (key, value) VALUES ('scene_model', '"qwen/qwen3-235b-a22b-2507"') ON CONFLICT (key) DO NOTHING;
      INSERT INTO app_settings (key, value) VALUES ('proactive_model', '"qwen/qwen3-235b-a22b-2507"') ON CONFLICT (key) DO NOTHING;
      INSERT INTO app_settings (key, value) VALUES ('tip_thankyou_model', '"qwen/qwen3-235b-a22b-2507"') ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v45_update_template_ages',
    sql: `
      UPDATE companion_templates SET age = 18 WHERE name = 'Luna';
      UPDATE companion_templates SET age = 21 WHERE name = 'Sophia';
      UPDATE companion_templates SET age = 20 WHERE name = 'Aria';
      UPDATE companion_templates SET age = 19 WHERE name = 'Emma';
      UPDATE companion_templates SET age = 18 WHERE name = 'Mia';
      UPDATE companion_templates SET age = 23 WHERE name = 'Isabella';
      UPDATE companion_templates SET age = 18 WHERE name = 'Chloe';
      UPDATE companion_templates SET age = 19 WHERE name = 'Lily';
      UPDATE companion_templates SET age = 25 WHERE name = 'Zara';
      UPDATE companion_templates SET age = 20 WHERE name = 'Ruby';
      UPDATE companion_templates SET age = 22 WHERE name = 'Jade';
      UPDATE companion_templates SET age = 18 WHERE name = 'Violet';
      UPDATE companion_templates SET age = 18 WHERE name = 'Sakura';
      UPDATE companion_templates SET age = 20 WHERE name = 'Yuki';
      UPDATE companion_templates SET age = 18 WHERE name = 'Hana';
      UPDATE companion_templates SET age = 22 WHERE name = 'Rei';
      UPDATE companion_templates SET age = 19 WHERE name = 'Aiko';
      UPDATE companion_templates SET age = 21 WHERE name = 'Mei';
    `,
  },
  {
    name: 'v46_ts_click_id',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS ts_click_id TEXT;`,
  },
  {
    name: 'v47_fix_telegram_email_type',
    sql: `UPDATE users SET email_type = 'synthetic' WHERE email LIKE '%@telegram.lovetta.ai' AND (email_type IS NULL OR email_type != 'synthetic');`,
  },
  {
    name: 'v48_utm_content',
    sql: `ALTER TABLE visitors ADD COLUMN IF NOT EXISTS utm_content TEXT;`,
  },
  {
    name: 'v49_user_utm_columns',
    sql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS utm_medium TEXT;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS utm_campaign TEXT;
    `,
  },
  {
    name: 'v50_web_content_level_2_enable_video',
    sql: `
      UPDATE app_settings SET value = '2' WHERE key = 'text_level_web';
      UPDATE app_settings SET value = '2' WHERE key = 'image_level_web';
      UPDATE app_settings SET value = 'true' WHERE key = 'enable_video_generation';
    `,
  },
  {
    name: 'v51_appstore_text_level_1',
    sql: `UPDATE app_settings SET value = '1' WHERE key = 'text_level_appstore';`,
  },
  {
    name: 'v52_app_feedback',
    sql: `
      CREATE TABLE IF NOT EXISTS app_feedback (
        id          SERIAL PRIMARY KEY,
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        rating      INTEGER NOT NULL CHECK (rating >= 1 AND rating <= 5),
        feedback    TEXT,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_app_feedback_user ON app_feedback(user_id);
    `,
  },
  {
    name: 'v53_demo_audio_and_auto_audio',
    sql: `
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS demo_audio_url TEXT;
      ALTER TABLE user_preferences ADD COLUMN IF NOT EXISTS auto_audio BOOLEAN DEFAULT false;
    `,
  },
  {
    name: 'v54_seed_demo_audio_urls',
    sql: `
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-luna.mp3' WHERE name = 'Luna';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-sophia.mp3' WHERE name = 'Sophia';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-aria.mp3' WHERE name = 'Aria';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-emma.mp3' WHERE name = 'Emma';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-mia.mp3' WHERE name = 'Mia';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-isabella.mp3' WHERE name = 'Isabella';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-chloe.mp3' WHERE name = 'Chloe';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-lily.mp3' WHERE name = 'Lily';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-zara.mp3' WHERE name = 'Zara';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-ruby.mp3' WHERE name = 'Ruby';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-jade.mp3' WHERE name = 'Jade';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-violet.mp3' WHERE name = 'Violet';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-sakura.mp3' WHERE name = 'Sakura';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-yuki.mp3' WHERE name = 'Yuki';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-hana.mp3' WHERE name = 'Hana';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-rei.mp3' WHERE name = 'Rei';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-aiko.mp3' WHERE name = 'Aiko';
      UPDATE companion_templates SET demo_audio_url = '${R2}/audio/demo/demo-mei.mp3' WHERE name = 'Mei';
    `,
  },
  {
    name: 'v55_fish_audio_voices',
    sql: `
      -- Migrate from ElevenLabs to Fish.audio voice IDs
      -- Realistic templates
      UPDATE companion_templates SET voice_id = '83c19893c4974594839bd2d101b1fd66' WHERE name = 'Luna';
      UPDATE companion_templates SET voice_id = '7e9a17104fd644bb86b91a240b4f2055' WHERE name = 'Sophia';
      UPDATE companion_templates SET voice_id = 'b089032e45db460fb1934ece75a8c51d' WHERE name = 'Aria';
      UPDATE companion_templates SET voice_id = '8126dcf7ccd949a2b4d83c328efb91a5' WHERE name = 'Emma';
      UPDATE companion_templates SET voice_id = '13ea42e651954876a59109ba40c8cdb2' WHERE name = 'Mia';
      UPDATE companion_templates SET voice_id = '22550e2d849b44e18c7df57f61e666f9' WHERE name = 'Isabella';
      UPDATE companion_templates SET voice_id = '3c274731ecfb45e99f2dd5f65b32b518' WHERE name = 'Chloe';
      UPDATE companion_templates SET voice_id = 'db841cac47164082b26fcfe54c27748d' WHERE name = 'Lily';
      UPDATE companion_templates SET voice_id = '42e70f5bc7b34a9e84abbbd6ec5572d0' WHERE name = 'Zara';
      UPDATE companion_templates SET voice_id = '8ef4a238714b45718ce04243307c57a7' WHERE name = 'Ruby';
      UPDATE companion_templates SET voice_id = '37ab9e84be5b42a18681adb35ab988d1' WHERE name = 'Jade';
      UPDATE companion_templates SET voice_id = '58c1e4127a924d678a1a9d49e3751669' WHERE name = 'Violet';

      -- Anime templates
      UPDATE companion_templates SET voice_id = 'df5c6c19dca944918dcbd6f1368fd02f' WHERE name = 'Sakura';
      UPDATE companion_templates SET voice_id = 'd60c136243984ec78a3be125b2f38faf' WHERE name = 'Yuki';
      UPDATE companion_templates SET voice_id = '08b50a4cac844cea91a4b396bd1d10c3' WHERE name = 'Hana';
      UPDATE companion_templates SET voice_id = '584afa907518428fac9b04c92ec8a563' WHERE name = 'Rei';
      UPDATE companion_templates SET voice_id = '42f70c38fa054b65a6baecd4f817d696' WHERE name = 'Aiko';
      UPDATE companion_templates SET voice_id = 'b1e436a2375f4cdfbefc432381e385f4' WHERE name = 'Mei';

      -- Migrate existing user companions (ElevenLabs → fish.audio)
      UPDATE user_companions SET voice_id = '83c19893c4974594839bd2d101b1fd66' WHERE voice_id = 'hA4zGnmTwX2NQiTRMt7o';
      UPDATE user_companions SET voice_id = '7e9a17104fd644bb86b91a240b4f2055' WHERE voice_id = 'rBUHN6YO9PJUwGXk13Jt';
      UPDATE user_companions SET voice_id = 'b089032e45db460fb1934ece75a8c51d' WHERE voice_id = 'KF337ZXYjoHdNuYUrufC';
      UPDATE user_companions SET voice_id = '8126dcf7ccd949a2b4d83c328efb91a5' WHERE voice_id = 'iCrDUkL56s3C8sCRl7wb';
      UPDATE user_companions SET voice_id = '3c274731ecfb45e99f2dd5f65b32b518' WHERE voice_id = 'FGY2WhTYpPnrIDTdsKH5';
      UPDATE user_companions SET voice_id = '83c19893c4974594839bd2d101b1fd66' WHERE voice_id = 'Xb7hH8MSUJpSbSDYk0k2';
      UPDATE user_companions SET voice_id = 'db841cac47164082b26fcfe54c27748d' WHERE voice_id = 'pFZP5JQG7iQjIQuC4Bku';
      UPDATE user_companions SET voice_id = 'b1e436a2375f4cdfbefc432381e385f4' WHERE voice_id = 'hpp4J3VqNfWAUOO0d1Us';
      UPDATE user_companions SET voice_id = '42f70c38fa054b65a6baecd4f817d696' WHERE voice_id = 'xctasy8XvGp2cVO9HL9k';
      UPDATE user_companions SET voice_id = '13ea42e651954876a59109ba40c8cdb2' WHERE voice_id = 'AyCt0WmAXUcPJR11zeeP';
      UPDATE user_companions SET voice_id = '42e70f5bc7b34a9e84abbbd6ec5572d0' WHERE voice_id = 'i4CzbCVWoqvD0P1QJCUL';
      UPDATE user_companions SET voice_id = '8ef4a238714b45718ce04243307c57a7' WHERE voice_id = 'jpICOesdLlRSc39O1UB5';
      UPDATE user_companions SET voice_id = '37ab9e84be5b42a18681adb35ab988d1' WHERE voice_id = '6tHWtWy43FFxMeA73K4c';
      UPDATE user_companions SET voice_id = 'd60c136243984ec78a3be125b2f38faf' WHERE voice_id = 'wNvqdMNs9MLd1PG6uWuY';
      UPDATE user_companions SET voice_id = 'df5c6c19dca944918dcbd6f1368fd02f' WHERE voice_id = 'z12gfZvqqjJ9oHFbB5i6';
      UPDATE user_companions SET voice_id = '584afa907518428fac9b04c92ec8a563' WHERE voice_id = 'ytfkKJNB1AXxIr8dKm5H';
      UPDATE user_companions SET voice_id = '08b50a4cac844cea91a4b396bd1d10c3' WHERE voice_id = 'OHY6EjdeHKeQymoihwfz';
      UPDATE user_companions SET voice_id = '22550e2d849b44e18c7df57f61e666f9' WHERE voice_id = 'nPpkc230TdYdntJKFNby';

      -- Catch-all: any remaining old voice IDs → default
      UPDATE user_companions SET voice_id = 'b089032e45db460fb1934ece75a8c51d'
        WHERE voice_id NOT IN (
          '83c19893c4974594839bd2d101b1fd66','7e9a17104fd644bb86b91a240b4f2055','b089032e45db460fb1934ece75a8c51d',
          '8126dcf7ccd949a2b4d83c328efb91a5','3c274731ecfb45e99f2dd5f65b32b518','db841cac47164082b26fcfe54c27748d',
          '42e70f5bc7b34a9e84abbbd6ec5572d0','8ef4a238714b45718ce04243307c57a7','37ab9e84be5b42a18681adb35ab988d1',
          '58c1e4127a924d678a1a9d49e3751669','13ea42e651954876a59109ba40c8cdb2','b1e436a2375f4cdfbefc432381e385f4',
          'df5c6c19dca944918dcbd6f1368fd02f','d60c136243984ec78a3be125b2f38faf','08b50a4cac844cea91a4b396bd1d10c3',
          '584afa907518428fac9b04c92ec8a563','42f70c38fa054b65a6baecd4f817d696','22550e2d849b44e18c7df57f61e666f9'
        );

      -- Update defaults
      ALTER TABLE companion_templates ALTER COLUMN voice_id SET DEFAULT 'b089032e45db460fb1934ece75a8c51d';
      ALTER TABLE user_companions ALTER COLUMN voice_id SET DEFAULT 'b089032e45db460fb1934ece75a8c51d';
    `,
  },
  {
    name: 'v56_replace_bad_voices',
    sql: `
      -- Replace 6 low-quality fish.audio voices with better ones
      -- Templates
      UPDATE companion_templates SET voice_id = '933563129e564b19a115bedd57b7406a' WHERE voice_id = '7e9a17104fd644bb86b91a240b4f2055';
      UPDATE companion_templates SET voice_id = 'c2623f0c075b4492ac367989aee1576f' WHERE voice_id = '58c1e4127a924d678a1a9d49e3751669';
      UPDATE companion_templates SET voice_id = 'b545c585f631496c914815291da4e893' WHERE voice_id = '3c274731ecfb45e99f2dd5f65b32b518';
      UPDATE companion_templates SET voice_id = 'e3cd384158934cc9a01029cd7d278634' WHERE voice_id = '83c19893c4974594839bd2d101b1fd66';
      UPDATE companion_templates SET voice_id = 'b347db033a6549378b48d00acb0d06cd' WHERE voice_id = 'db841cac47164082b26fcfe54c27748d';
      UPDATE companion_templates SET voice_id = '59e9dc1cb20c452584788a2690c80970' WHERE voice_id = '42f70c38fa054b65a6baecd4f817d696';

      -- User companions
      UPDATE user_companions SET voice_id = '933563129e564b19a115bedd57b7406a' WHERE voice_id = '7e9a17104fd644bb86b91a240b4f2055';
      UPDATE user_companions SET voice_id = 'c2623f0c075b4492ac367989aee1576f' WHERE voice_id = '58c1e4127a924d678a1a9d49e3751669';
      UPDATE user_companions SET voice_id = 'b545c585f631496c914815291da4e893' WHERE voice_id = '3c274731ecfb45e99f2dd5f65b32b518';
      UPDATE user_companions SET voice_id = 'e3cd384158934cc9a01029cd7d278634' WHERE voice_id = '83c19893c4974594839bd2d101b1fd66';
      UPDATE user_companions SET voice_id = 'b347db033a6549378b48d00acb0d06cd' WHERE voice_id = 'db841cac47164082b26fcfe54c27748d';
      UPDATE user_companions SET voice_id = '59e9dc1cb20c452584788a2690c80970' WHERE voice_id = '42f70c38fa054b65a6baecd4f817d696';
    `,
  },
  {
    name: 'v57_messages_media_error',
    sql: `ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_error TEXT;`,
  },
  {
    name: 'v58_user_profile',
    sql: `
      CREATE TABLE IF NOT EXISTS user_profile (
        user_id                UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        display_name           TEXT,
        age_band               TEXT,
        timezone               TEXT,
        preferred_style        TEXT,
        kink_tags              TEXT[] DEFAULT '{}'::TEXT[],
        narrative_voice        TEXT,
        typical_message_length TEXT,
        created_at             TIMESTAMPTZ DEFAULT NOW(),
        updated_at             TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_user_profile_user ON user_profile(user_id);
    `,
  },
  {
    name: 'v59_digest_enabled_setting',
    sql: `
      INSERT INTO app_settings (key, value)
      VALUES ('digest_enabled', 'false'::jsonb)
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v60_user_events',
    sql: `
      CREATE TABLE IF NOT EXISTS user_events (
        id          BIGSERIAL PRIMARY KEY,
        user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        event_type  TEXT NOT NULL,
        metadata    JSONB DEFAULT '{}'::jsonb,
        created_at  TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_user_events_user ON user_events(user_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_user_events_type ON user_events(event_type, created_at);
    `,
  },
  {
    name: 'v61_chat_research_improvements',
    sql: `
      CREATE TABLE IF NOT EXISTS conversation_scene_state (
        conversation_id    UUID PRIMARY KEY REFERENCES conversations(id) ON DELETE CASCADE,
        language           TEXT,
        active_roleplay    BOOLEAN DEFAULT FALSE,
        scene_state        JSONB DEFAULT '{}'::jsonb,
        last_user_intent   TEXT,
        last_updated_at    TIMESTAMPTZ DEFAULT NOW(),
        created_at         TIMESTAMPTZ DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_scene_state_active ON conversation_scene_state(active_roleplay, last_updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_scene_state_json ON conversation_scene_state USING GIN(scene_state);

      ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS preferred_language TEXT;
      ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS preferred_media_type TEXT;
      ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS response_depth TEXT;
      ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS preferred_companion_style TEXT;
      ALTER TABLE user_profile ADD COLUMN IF NOT EXISTS last_style_observed_at TIMESTAMPTZ;

      CREATE TABLE IF NOT EXISTS value_prompt_events (
        id              BIGSERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id    UUID REFERENCES user_companions(id) ON DELETE SET NULL,
        conversation_id UUID REFERENCES conversations(id) ON DELETE SET NULL,
        prompt_type     TEXT NOT NULL,
        reason          TEXT NOT NULL,
        surface         TEXT DEFAULT 'chat',
        metadata        JSONB DEFAULT '{}'::jsonb,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        converted_at    TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_value_prompt_user ON value_prompt_events(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_value_prompt_reason ON value_prompt_events(reason, created_at DESC);

      CREATE TABLE IF NOT EXISTS reactivation_messages (
        id              BIGSERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        companion_id    UUID REFERENCES user_companions(id) ON DELETE SET NULL,
        conversation_id UUID REFERENCES conversations(id) ON DELETE CASCADE,
        message_id      UUID REFERENCES messages(id) ON DELETE SET NULL,
        reason          TEXT NOT NULL,
        status          TEXT DEFAULT 'sent',
        metadata        JSONB DEFAULT '{}'::jsonb,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        responded_at    TIMESTAMPTZ
      );
      CREATE INDEX IF NOT EXISTS idx_reactivation_user ON reactivation_messages(user_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_reactivation_conversation ON reactivation_messages(conversation_id, created_at DESC);

      ALTER TABLE messages ADD COLUMN IF NOT EXISTS language TEXT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS intent_tags TEXT[] DEFAULT '{}'::TEXT[];
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS quality_flags TEXT[] DEFAULT '{}'::TEXT[];
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_intent TEXT;
      ALTER TABLE messages ADD COLUMN IF NOT EXISTS monetization_prompt_reason TEXT;
      CREATE INDEX IF NOT EXISTS idx_messages_language ON messages(language, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_intent_tags ON messages USING GIN(intent_tags);

      INSERT INTO app_settings (key, value) VALUES
        ('value_prompt_enabled', 'true'::jsonb),
        ('free_reactivation_enabled', 'true'::jsonb),
        ('chat_insights_enabled', 'true'::jsonb)
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v62_email_notifications_default_on',
    sql: `
      ALTER TABLE user_preferences ALTER COLUMN notify_new_messages SET DEFAULT true;

      INSERT INTO user_preferences (user_id, notify_new_messages, proactive_messages, updated_at)
      SELECT id, true, true, NOW()
      FROM users
      WHERE deleted_at IS NULL
      ON CONFLICT (user_id) DO UPDATE SET
        notify_new_messages = true,
        updated_at = NOW();
    `,
  },
  {
    name: 'v63_remap_orphan_voice_to_crystal',
    sql: `
      -- Orphan voice ID 'hA4zGnmTwX2NQiTRMt7o' is no longer in the catalog
      -- (web/src/lib/voices.js) after the rebuild. Remap to Crystal — the
      -- most popular catalog voice — so playback works for affected picks.
      UPDATE user_companions SET voice_id = 'e3cd384158934cc9a01029cd7d278634' WHERE voice_id = 'hA4zGnmTwX2NQiTRMt7o';
      UPDATE companion_templates SET voice_id = 'e3cd384158934cc9a01029cd7d278634' WHERE voice_id = 'hA4zGnmTwX2NQiTRMt7o';
    `,
  },
  {
    name: 'v64_proactive_messages_kill_switch',
    sql: `
      -- Kill switch for the proactive-messaging system. 149 proactives sent
      -- last 30d → 1 reply ever (0.67% lifetime reply rate). Default OFF;
      -- flip to "true" in admin Settings if/when the system is rebuilt.
      INSERT INTO app_settings (key, value) VALUES
        ('proactive_messages_enabled', 'false'::jsonb)
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v65_tips_stripe_session_id',
    sql: `
      -- Tip-flow observability: track every checkout-session initiation, not
      -- only Stripe-confirmed payment intents. Combined with status='pending'
      -- rows written at checkout creation, this makes abandoned/failed tips
      -- visible in the tips table.
      ALTER TABLE tips ADD COLUMN IF NOT EXISTS stripe_session_id TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tips_stripe_session_id
        ON tips(stripe_session_id)
        WHERE stripe_session_id IS NOT NULL;
    `,
  },
  {
    name: 'v66_free_user_hard_caps',
    sql: `
      -- Hard caps on free-tier spend beyond the existing weekly threshold.
      -- Daily $0.30 slows runaway burn within a single day; lifetime $5.00
      -- ends the free trial once a user has clearly used it up. Both can
      -- be tuned in admin Settings; 0 disables the respective cap.
      INSERT INTO app_settings (key, value) VALUES
        ('free_daily_cost_cap_usd', '"0.30"'),
        ('free_lifetime_cost_cap_usd', '"5.00"')
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v67_welcome_flow_b_skip_create',
    sql: `
      -- Welcome flow B: auto-provision Lily + opener at signup time so the
      -- first thing a new user sees is a chat already in progress (not a
      -- pricing modal or companion picker). Diagnosed 2026-05-30: 55% of
      -- 5-min ghosters never made it past the post-signup screens.

      ALTER TABLE user_companions ADD COLUMN IF NOT EXISTS auto_provisioned BOOLEAN NOT NULL DEFAULT FALSE;
      CREATE INDEX IF NOT EXISTS idx_user_companions_auto
        ON user_companions(user_id, auto_provisioned)
        WHERE auto_provisioned = TRUE;

      -- Pre-baked opener per template — sidesteps the 3-12s LLM call that
      -- currently blocks first-message render in companion-api.js.
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS opener_line TEXT;
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS opener_context TEXT;
      ALTER TABLE companion_templates ADD COLUMN IF NOT EXISTS opener_scene TEXT;

      UPDATE companion_templates
      SET opener_line = 'Hey :) you''re new here, right? What should I call you?',
          opener_context = 'glances up, half-smiling',
          opener_scene = 'Soft afternoon light'
      WHERE name = 'Lily';

      -- Feature flag + A/B config. Default OFF until manually flipped in admin.
      INSERT INTO app_settings (key, value) VALUES
        ('welcome_flow_B_skip_create', 'false'),
        ('welcome_flow_B_variant_pct', '50'),
        ('welcome_flow_B_template_name', '"Lily"'),
        ('welcome_flow_B_defer_paywall_until_msgs', '3'),
        ('first_message_style', '"casual_question_v1"'),
        ('plan_modal_defer_msgs', '3')
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v68_hard_paywall',
    sql: `
      -- Hard paywall: a subscription is required to use the app at all.
      -- New signups hit a non-dismissable paywall right after signup — no
      -- companion creation, no chat until they pay.
      --
      -- Existing users are GRANDFATHERED: anyone whose users.created_at is
      -- before hard_paywall_cutover_at keeps the legacy free-tier cost caps
      -- (free_daily_cost_cap_usd / free_lifetime_cost_cap_usd /
      -- tip_request_threshold_free_usd), which is why those settings stay.
      --
      -- Seeded OFF. The flag is flipped in admin Settings at the moment the
      -- new iOS build is submitted for review, so the reviewer's session
      -- matches the updated App Store listing (Guideline 2.3.1: remotely
      -- flipping a reviewed freemium app to a hard paywall is a rejection
      -- pattern, and this app loads its UI from lovetta.ai/my/).
      INSERT INTO app_settings (key, value) VALUES
        ('hard_paywall_enabled', 'false')
      ON CONFLICT (key) DO NOTHING;

      -- Grandfather line, stamped at migration time so every user who exists
      -- when this deploys keeps the free tier.
      INSERT INTO app_settings (key, value)
      SELECT 'hard_paywall_cutover_at', to_jsonb(NOW()::text)
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    // Subscriptions granted by support as compensation (billing.js grantSubscription): who, how
    // long and why. The access itself is a subscriptions row with payment_provider 'gift'.
    name: 'v69_subscription_grants',
    sql: `
      CREATE TABLE IF NOT EXISTS subscription_grants (
        id              SERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subscription_id INTEGER,
        months          INTEGER NOT NULL,
        reason          TEXT NOT NULL,
        granted_by      TEXT,
        created_at      TIMESTAMPTZ DEFAULT NOW()
      );
    `,
  },
  {
    // Android app (Google Play): its own content levels. Google Play does not allow sexual
    // content, so both start at 0 (light flirt, fully clothed); admin Settings can change them.
    name: 'v70_playstore_content_levels',
    sql: `
      INSERT INTO app_settings (key, value) VALUES
        ('text_level_playstore', '0'),
        ('image_level_playstore', '0')
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    // The image content level a catalogued photo/video was made at. Reuse across users only hands
    // out media at or below the viewer's level (media-chat.js findReusableMedia). Older rows are
    // NULL and count as level 2 (the web level they were mostly made at).
    name: 'v71_companion_media_content_level',
    sql: `ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS content_level SMALLINT;`,
  },
  {
    // thedrummer/rocinante-12b was withdrawn from OpenRouter (404 "no provider serves this model",
    // seen 2026-11-08). Same author, same 12B size, still served.
    name: 'v72_replace_rocinante',
    sql: `UPDATE app_settings SET value = '"thedrummer/unslopnemo-12b"' WHERE key = 'openrouter_fallback_model' AND value = '"thedrummer/rocinante-12b"';
          UPDATE app_settings SET value = '"thedrummer/unslopnemo-12b"' WHERE key = 'openrouter_model' AND value = '"thedrummer/rocinante-12b"';`,
  },
  {
    // #809: photos/videos «on their way» for days (one since 2026-07-10) — generation died with a
    // restart. The app now resolves these itself (chat-api.js resolveStaleMediaPending).
    name: 'v73_media_clear_stale_pending',
    sql: `UPDATE messages SET media_pending = FALSE, media_type = NULL,
            media_error = COALESCE(media_error, 'stale_pending: generation never finished')
          WHERE media_pending = TRUE AND media_url IS NULL AND created_at < NOW() - INTERVAL '1 day';`,
  },
  {
    // #809: 223 users had hard-bounced (delivery-failure reports in admin_emails), 3 were switched
    // off — the bounce webhook was dead. Switch off every address with a permanent (5.x.x) failure.
    name: 'v73_media_email_backfill_bounces',
    sql: `UPDATE users u SET email_disabled = TRUE, email_disabled_reason = 'bounced'
          FROM (
            SELECT DISTINCT LOWER(substring(body_text FROM 'Final-Recipient: *rfc822; *<?([^[:space:]<>;]+@[^[:space:]<>;]+)')) AS e
            FROM admin_emails
            WHERE direction = 'inbound'
              AND (from_address ILIKE 'mailer-daemon@%' OR from_address ILIKE 'postmaster@%')
              AND body_text ~* 'Status: *5\\.[0-9]+\\.[0-9]+'
          ) b
          WHERE b.e IS NOT NULL
            AND (LOWER(u.email) = b.e OR LOWER(u.real_email) = b.e)
            AND NOT COALESCE(u.email_disabled, FALSE);`,
  },
  {
    // Money tracking (#809). billing_events stored only the event type; now every store event
    // keeps who, what, where and how much, so revenue, renewals and same-day cancels can be
    // counted from our own data. subscriptions get the store, the product, when it was bought
    // and when auto-renew was last switched off. retention_touches records the in-character
    // notes sent to payers (cancelled auto-renew / quiet on day 2) so their effect is measurable.
    name: 'v74_money_tracking',
    sql: `
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS user_id UUID;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS store TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS product_id TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS plan TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS period_type TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS environment TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS price_usd NUMERIC(10,2);
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS currency TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS price_local NUMERIC(12,2);
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS takehome_pct NUMERIC(6,4);
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS country TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS cancel_reason TEXT;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS renewal_number INTEGER;
      ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS event_at TIMESTAMPTZ;
      CREATE INDEX IF NOT EXISTS idx_billing_events_user ON billing_events(user_id, processed_at);
      CREATE INDEX IF NOT EXISTS idx_billing_events_type ON billing_events(event_type, processed_at);

      -- Derivable backfill: every non-RevenueCat row came from the card webhook.
      UPDATE billing_events SET store = 'stripe' WHERE store IS NULL AND event_type NOT LIKE 'revenuecat:%';

      ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS store TEXT;
      ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS product_id TEXT;
      ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS purchased_at TIMESTAMPTZ;
      ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ;

      -- Store backfill: card rows are Stripe, gift/manual are ours; a store row is Google Play
      -- when its owner signed up in the Android app, else the App Store (web sign-ups buy in the
      -- iPhone app — card checkout is off). The admin "refresh from RevenueCat" action corrects
      -- the guess from RevenueCat's own record.
      UPDATE subscriptions SET store = CASE
          WHEN payment_provider = 'stripe' OR stripe_subscription_id IS NOT NULL THEN 'stripe'
          WHEN payment_provider IN ('gift', 'manual') THEN payment_provider
          WHEN payment_provider = 'revenuecat' AND EXISTS (
            SELECT 1 FROM users u WHERE u.id = subscriptions.user_id AND u.device_type = 'android') THEN 'play_store'
          WHEN payment_provider = 'revenuecat' THEN 'app_store'
          ELSE NULL END
        WHERE store IS NULL;
      UPDATE subscriptions SET purchased_at = created_at WHERE purchased_at IS NULL;

      CREATE TABLE IF NOT EXISTS retention_touches (
        id              SERIAL PRIMARY KEY,
        user_id         UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        kind            TEXT NOT NULL,
        ref             TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'pending',
        due_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        companion_id    UUID,
        conversation_id UUID,
        message_id      UUID,
        skip_reason     TEXT,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        sent_at         TIMESTAMPTZ,
        UNIQUE (user_id, kind, ref)
      );
      CREATE INDEX IF NOT EXISTS idx_retention_touches_due ON retention_touches(status, due_at);

      INSERT INTO app_settings (key, value) VALUES ('retention_touches_enabled', 'true')
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    // Telegram removed for good (owner, 12.12.2026): backup first, then drop the column, the table and the settings.
    name: 'v_remove_telegram',
    sql: `
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'users' AND column_name = 'telegram_id') THEN
          EXECUTE 'CREATE TABLE IF NOT EXISTS bak_users_telegram_id_20261212 AS SELECT id, telegram_id FROM users WHERE telegram_id IS NOT NULL';
        END IF;
        IF to_regclass('telegram_users') IS NOT NULL THEN
          EXECUTE 'CREATE TABLE IF NOT EXISTS bak_telegram_users_20261212 AS SELECT * FROM telegram_users';
        END IF;
      END $$;
      CREATE TABLE IF NOT EXISTS bak_app_settings_telegram_20261212 AS SELECT * FROM app_settings WHERE key LIKE '%\\_telegram';
      DROP INDEX IF EXISTS idx_users_telegram_id;
      ALTER TABLE users DROP COLUMN IF EXISTS telegram_id;
      DROP TABLE IF EXISTS telegram_users;
      DELETE FROM app_settings WHERE key LIKE '%\\_telegram';
    `,
  },
  {
    // Created girls were all 18 (the app sends no age) whatever the portrait showed (review 22.12.2026).
    name: 'v75_custom_companion_age',
    sql: `
      CREATE TABLE IF NOT EXISTS backup_companion_age_v75 AS
        SELECT id, age FROM user_companions WHERE template_id IS NULL AND age = 18;
      UPDATE user_companions uc
         SET age = CASE ca.age WHEN '18-22' THEN 21 WHEN '23-29' THEN 25 WHEN '30-39' THEN 33 WHEN '40-50' THEN 45 ELSE uc.age END
        FROM custom_avatars ca
       WHERE uc.template_id IS NULL AND uc.age = 18 AND ca.image_url = uc.avatar_url;
    `,
  },
  {
    // Owner 23.12.2026: keep paying users — photos pause at $4 of monthly cost, not $1.
    name: 'v76_paid_media_limit_4',
    sql: `UPDATE app_settings SET value = '"4"' WHERE key = 'tip_request_threshold_usd';
      -- euryale is gone from the provider: fresh databases still got it from the old seed
      UPDATE app_settings SET value = '"qwen/qwen3-235b-a22b-2507"' WHERE key = 'openrouter_model' AND value::text LIKE '%euryale%';
      UPDATE app_settings SET value = '"thedrummer/unslopnemo-12b"' WHERE key = 'openrouter_fallback_model' AND value::text LIKE '%euryale%';`,
  },
  {
    // #1342: the verification mail waits for the first message; everyone who signed up before already got theirs
    name: 'v77_verify_sent_at',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS verify_sent_at TIMESTAMPTZ;
      UPDATE users SET verify_sent_at = created_at WHERE auth_provider = 'email' AND verify_sent_at IS NULL;`,
  },
  {
    // #1358, owner 23.12.2026: compared on real chats, every reply now comes from Qwen4-Max
    name: 'v78_chat_model_qwen4_max',
    sql: `UPDATE app_settings SET value = '"qwen/qwen4-max"' WHERE key = 'openrouter_model';`,
  },
  {
    // #1459: in the control group the paywall promised "Lily is waiting" and the buyer then landed
    // on an empty home. Everyone now gets her chat ready (9 buyers of 1728 vs 8 of 1813 before).
    name: 'v79_welcome_girl_for_everyone',
    sql: `INSERT INTO app_settings (key, value) VALUES ('welcome_flow_B_variant_pct', '100')
          ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;`,
  },
  {
    // #1465: an event counts as done only after it was applied.
    name: 'v80_billing_events_applied_at',
    sql: `ALTER TABLE billing_events ADD COLUMN IF NOT EXISTS applied_at TIMESTAMPTZ;
          UPDATE billing_events SET applied_at = processed_at WHERE applied_at IS NULL;`,
  },
  {
    // Owner 24.12.2026 (#1455): the paywall promises photos; pause them at $8 of monthly cost, not $4.
    name: 'v81_paid_media_limit_8',
    sql: `UPDATE app_settings SET value = '"8"' WHERE key = 'tip_request_threshold_usd';`,
  },
  {
    // #1465: the order of store events, so an old one retried late changes nothing.
    name: 'v82_subscriptions_last_event_at',
    sql: `ALTER TABLE subscriptions ADD COLUMN IF NOT EXISTS last_event_at TIMESTAMPTZ;`,
  },
  {
    // #1477: one morning note and one photo of the day per user per local day
    name: 'v84_daily_moments',
    sql: `CREATE TABLE IF NOT EXISTS daily_moments (
            id           SERIAL PRIMARY KEY,
            user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            companion_id UUID REFERENCES user_companions(id) ON DELETE SET NULL,
            day          DATE NOT NULL,
            kind         TEXT NOT NULL,
            message_id   UUID,
            created_at   TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE (user_id, day, kind)
          );`,
  },
  {
    // #1477: the 30-day gift (a new look and a video), once per user
    name: 'v85_subscription_gifts',
    sql: `CREATE TABLE IF NOT EXISTS subscription_gifts (
            user_id      UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
            companion_id UUID REFERENCES user_companions(id) ON DELETE SET NULL,
            status       TEXT NOT NULL DEFAULT 'working',
            attempts     INTEGER NOT NULL DEFAULT 0,
            image_url    TEXT,
            video_url    TEXT,
            message_id   UUID,
            created_at   TIMESTAMPTZ DEFAULT NOW(),
            updated_at   TIMESTAMPTZ DEFAULT NOW()
          );`,
  },
  {
    // #1477: Android devices for Firebase push
    name: 'v86_fcm_subscriptions',
    sql: `CREATE TABLE IF NOT EXISTS fcm_subscriptions (
            device_token TEXT PRIMARY KEY,
            user_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            created_at   TIMESTAMPTZ DEFAULT NOW()
          );
          CREATE INDEX IF NOT EXISTS idx_fcm_subscriptions_user ON fcm_subscriptions(user_id);`,
  },
  {
    name: 'v86_engagement_settings',
    sql: `INSERT INTO app_settings (key, value) VALUES ('morning_note_enabled', 'true'), ('anniversary_gift_enabled', 'true')
          ON CONFLICT (key) DO NOTHING;`,
  },
  {
    // #1482, Apple 5.1.2(i): consent that names who receives the data, with «Not now» and a way back.
    name: 'v88_ai_consent_named',
    sql: `ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_named_consent_at TIMESTAMPTZ;
          ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_consent_declined_at TIMESTAMPTZ;`,
  },
  {
    // #1525: the library outlives the girl it was made for — it used to be deleted with her.
    name: 'v89_library_never_deleted',
    sql: `ALTER TABLE companion_media ALTER COLUMN companion_id DROP NOT NULL;
          ALTER TABLE companion_media DROP CONSTRAINT IF EXISTS companion_media_companion_id_fkey;
          ALTER TABLE companion_media ADD CONSTRAINT companion_media_companion_id_fkey
            FOREIGN KEY (companion_id) REFERENCES user_companions(id) ON DELETE SET NULL;`,
  },
  {
    // #1529/#1530: holiday looks, what she sends unasked, and the end of the free tier (owner,
    // 24.12: everyone pays). The holiday stays switched off until its pictures were looked at.
    name: 'v90_holidays_and_drops',
    sql: `ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS holiday TEXT;
          ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS holiday_batch TEXT;
          ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS holiday_scene SMALLINT;
          ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS caption TEXT;
          ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS labeled_at TIMESTAMPTZ;
          CREATE INDEX IF NOT EXISTS idx_companion_media_holiday ON companion_media(holiday_batch);
          CREATE TABLE IF NOT EXISTS media_drops (
            id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
            user_id     UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            key         TEXT NOT NULL,
            media_url   TEXT,
            message_id  UUID,
            created_at  TIMESTAMPTZ DEFAULT NOW(),
            UNIQUE (user_id, key)
          );
          INSERT INTO app_settings (key, value) VALUES
            ('holiday_prepare_enabled', 'false'), ('holiday_live', 'false'),
            ('holiday_mail_live', 'false'), ('media_drops_enabled', 'false')
          ON CONFLICT (key) DO NOTHING;
          UPDATE app_settings SET value = to_jsonb('2000-01-01T00:00:00Z'::text), updated_at = NOW()
           WHERE key = 'hard_paywall_cutover_at';`,
  },
  {
    // One avatar picture was a solid black file; its poster is now a frame of its own video (#1587).
    name: 'v91_black_avatar_poster',
    sql: `
      UPDATE custom_avatars SET image_url = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/poster-avatar-10.jpg' WHERE image_url = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/0de421d8-a44c-4148-9d20-d930ce08ae94.jpg';
      UPDATE user_companions SET avatar_url = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/poster-avatar-10.jpg' WHERE avatar_url = 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/0de421d8-a44c-4148-9d20-d930ce08ae94.jpg';
    `,
  },
  {
    // One verdict per picture or video (#1639): nothing is shown that did not pass.
    name: 'v92_media_checks',
    sql: `
      CREATE TABLE IF NOT EXISTS media_checks (
        url TEXT PRIMARY KEY,
        media_type TEXT NOT NULL,
        ok BOOLEAN NOT NULL,
        reasons TEXT[] NOT NULL DEFAULT '{}',
        level INTEGER,
        face_box REAL[],
        checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO app_settings (key, value) VALUES ('media_check_backfill', 'false'::jsonb) ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    // #1639: the check read this anime face as a child. Nobody can pick it any more; the row stays.
    name: 'v93_young_looking_face_off',
    sql: `UPDATE companion_templates SET is_active = FALSE WHERE avatar_url LIKE '%/avatars/anime/f3acc5f3-%';`,
  },
  {
    // #1639: faces that read as a child's or had passers-by, redrawn (same woman, adult, alone). The old
    // files stay; their clips no longer go with the new face.
    name: 'v94_adult_faces',
    sql: `
      CREATE TEMP TABLE face_swap (old TEXT, new TEXT);
      INSERT INTO face_swap VALUES
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/3b9b72ea-aae7-46d0-b896-f286019f8d21.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/c7ef53b4-0007-4381-844f-1036397131a8.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/3ebf8d37-0b72-46b1-b0c5-1fbfcd229122.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/909374a7-67b7-4efc-a696-15932b9c6b2b.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/7e81de2d-1f50-41a3-8564-820e1d971da8.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/11f5b095-980a-4ecb-ab8e-8f9b17af4646.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/8cc825e4-843b-4de7-b0ab-4f2acffcc006.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/b2259c5d-6549-4192-974d-0ab08f4b2391.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/91de6f92-5d82-4b1f-b99f-1f4ed51bdc6d.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/3971f002-c966-47c5-9115-8ec9ba505ad5.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/94b792fb-265f-4832-b374-411d2cbcc326.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/07ad8f8f-47b8-4550-ba88-03d450b8c960.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/eb827240-5aad-4ff7-9824-4fcb2e0db2f3.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/1fe37a47-788b-494f-b335-0c6fab470a56.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/03ebd213-a7b8-457b-ab70-bf8dcfd7db7f.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/d3fb787c-c222-4b64-acd8-b848b83ce1d4.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/b5130012-835e-4373-a74f-05c8beb5bc0d.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/ad554f48-7a52-4600-80c1-29ef075e926f.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/bd068b08-3ce1-4065-a502-6a3132c91926.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/b31cfde7-904b-40e9-acd0-840d1280a7d1.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/cb8991af-4a6b-4e76-b89c-bdac8d4d9287.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/8b45dce3-8ac9-440a-9d55-42b66655cf60.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/eca98ad7-0c90-4c61-8674-23332f38782a.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/4aea4df3-f287-41cb-8b56-c86eee8cbedd.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/poster-avatar-10.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/b20d0e9f-9c9d-4bd1-a90d-4c03b83c7e2d.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/anime/6eca50ae-a125-4309-816c-d799794d8843.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/84e4fc4d-9fe6-4785-9150-5f477b191ae6.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/anime/f3acc5f3-a839-401e-8faf-fdca12f9f93d.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/a6087b77-2104-4256-93e4-ad127ae3728b.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/efa7dca9-5f5f-432b-87d0-769478fcab19.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/4e78b550-2959-4850-9e2d-e071703a8297.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/0b01e9d3-9adb-4e7f-a8d9-fb26a37d79e2.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/553e8f0c-fced-4fc2-b572-91cdb6003cac.jpg'),
        ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/custom/6666fce3-8632-4031-9278-8b22fe76fea7.jpg', 'https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/13a09187-d1f4-4ebe-b173-64832332b9e7.jpg');
      UPDATE custom_avatars a SET image_url = s.new, video_url = NULL FROM face_swap s WHERE a.image_url = s.old;
      UPDATE companion_templates t SET avatar_url = s.new, video_url = NULL, is_active = TRUE FROM face_swap s WHERE t.avatar_url = s.old;
      UPDATE user_companions u SET avatar_url = s.new, video_url = NULL FROM face_swap s WHERE u.avatar_url = s.old;
      DROP TABLE face_swap;
      INSERT INTO media_checks (url, media_type, ok, level) VALUES ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/c7ef53b4-0007-4381-844f-1036397131a8.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/909374a7-67b7-4efc-a696-15932b9c6b2b.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/11f5b095-980a-4ecb-ab8e-8f9b17af4646.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/b2259c5d-6549-4192-974d-0ab08f4b2391.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/3971f002-c966-47c5-9115-8ec9ba505ad5.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/07ad8f8f-47b8-4550-ba88-03d450b8c960.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/1fe37a47-788b-494f-b335-0c6fab470a56.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/d3fb787c-c222-4b64-acd8-b848b83ce1d4.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/ad554f48-7a52-4600-80c1-29ef075e926f.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/b31cfde7-904b-40e9-acd0-840d1280a7d1.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/8b45dce3-8ac9-440a-9d55-42b66655cf60.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/4aea4df3-f287-41cb-8b56-c86eee8cbedd.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/b20d0e9f-9c9d-4bd1-a90d-4c03b83c7e2d.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/84e4fc4d-9fe6-4785-9150-5f477b191ae6.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/a6087b77-2104-4256-93e4-ad127ae3728b.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/4e78b550-2959-4850-9e2d-e071703a8297.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/553e8f0c-fced-4fc2-b572-91cdb6003cac.jpg', 'image', TRUE, 0), ('https://pub-62acb9c79ba940b1a2edf123ed6dfda6.r2.dev/avatars/adult/13a09187-d1f4-4ebe-b173-64832332b9e7.jpg', 'image', TRUE, 0) ON CONFLICT (url) DO NOTHING;
    `,
  },
  {
    // A face and scene that keep failing the check are not paid for again and again (#1666).
    name: 'v95_holiday_failures',
    sql: `
      CREATE TABLE IF NOT EXISTS holiday_failures (
        avatar_url TEXT NOT NULL,
        holiday    TEXT NOT NULL,
        scene      INTEGER NOT NULL,
        attempts   INTEGER NOT NULL DEFAULT 1,
        updated_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (avatar_url, holiday, scene)
      );
    `,
  },
  {
    // #1672: the welcome lines were still the recordings from before the voices moved engines.
    name: 'v96_demo_audio_current_voices',
    sql: `UPDATE companion_templates SET demo_audio_url = regexp_replace(demo_audio_url, '\\.mp3$', '-v2.mp3')
           WHERE demo_audio_url LIKE '%/audio/demo/%' AND demo_audio_url NOT LIKE '%-v2.mp3';`,
  },
  {
    // Every paid generation, shown or not: the spending limits read this (#1731).
    name: 'v97_generation_spend',
    sql: `
      CREATE TABLE IF NOT EXISTS generation_spend (
        id           BIGSERIAL PRIMARY KEY,
        user_id      UUID,
        companion_id UUID,
        model        TEXT NOT NULL,
        kind         TEXT NOT NULL,
        cost_usd     NUMERIC(10,6) NOT NULL DEFAULT 0,
        outcome      TEXT NOT NULL DEFAULT 'made',
        background   BOOLEAN NOT NULL DEFAULT FALSE,
        created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS idx_generation_spend_created ON generation_spend(created_at);
      INSERT INTO app_settings (key, value) VALUES
        ('generation_daily_limit_usd', '"15"'), ('generation_background_limit_usd', '"3"')
      ON CONFLICT (key) DO NOTHING;
    `,
  },
  {
    name: 'v98_taste_test',
    // A/B test: three messages and selfies before the paywall (tracker #1772). Off until switched on in Settings.
    sql: `
      CREATE TABLE IF NOT EXISTS taste_test (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        companion_id UUID NOT NULL,
        variant TEXT NOT NULL CHECK (variant IN ('paywall', 'taste')),
        used INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      INSERT INTO app_settings (key, value) VALUES ('taste_enabled', 'false'), ('taste_pct', '50') ON CONFLICT DO NOTHING;`,
  },
  {
    // #1802: any saved setting (notifications, a sent letter) created the row with explicit_content = false,
    // so the level fell to the mildest one though he never touched the switch. NULL = never touched.
    // Those who did switch it off cannot be told apart; the old values stay in the copy.
    name: 'v99_mature_untouched_is_null',
    sql: `
      CREATE TABLE IF NOT EXISTS bak_explicit_content_1802 AS
        SELECT user_id, explicit_content, updated_at FROM user_preferences;
      ALTER TABLE user_preferences ALTER COLUMN explicit_content DROP DEFAULT;
      UPDATE user_preferences SET explicit_content = NULL WHERE explicit_content = false;
    `,
  },
  {
    // #1809: the apology for #1802, one letter per person; a free month promised on switching auto-renew back on.
    name: 'v100_apology_and_renewal_gifts',
    sql: `
      CREATE TABLE IF NOT EXISTS apology_letters (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        wave TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'sending',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE TABLE IF NOT EXISTS renewal_gifts (
        user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
        days INTEGER NOT NULL CHECK (days BETWEEN 1 AND 90),
        valid_until TIMESTAMPTZ NOT NULL,
        status TEXT NOT NULL DEFAULT 'offered',
        request_id UUID NOT NULL DEFAULT gen_random_uuid(),
        note TEXT,
        applied_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    // The girl picker's skin and age filters were built but switched off (#1863).
    name: 'v101_girl_picker_filters_on',
    sql: `
      UPDATE app_settings SET value = 'true'::jsonb
       WHERE key IN ('enable_avatar_age_filter', 'enable_avatar_skin_filter');
    `,
  },
  {
    // With the filters on, wrong labels show: a fair girl under «Dark», a dark one under «Light» (#1863).
    name: 'v102_avatar_labels_match_the_pictures',
    sql: `
      UPDATE custom_avatars a SET hair = v.hair, skin = v.skin
        FROM (VALUES
          ('07ad8f8f-47b8-4550-ba88-03d450b8c960', 'other', 'light'),
          ('5580f18d-0ead-403f-9e35-4e02ab3f04d6', 'black', 'dark'),
          ('05f74a7f-db7c-4151-aed0-c96dd90aca19', 'black', 'asian'),
          ('33bdc7e6-d0e2-4f4a-b415-eab3ae5d734b', 'black', 'asian'),
          ('d3fb787c-c222-4b64-acd8-b848b83ce1d4', 'brunette', 'asian'),
          ('42e57b22-83a0-46d9-a968-a3a472d8e9a3', 'black', 'asian'),
          ('0c383558-e595-452a-8179-ecf6ed679404', 'black', 'dark'),
          ('d635aa3f-38b5-4fa0-bfca-f14be668a252', 'brunette', 'light'),
          ('7df9390d-4dd0-47b6-8303-34caa28612a7', 'blonde', 'light'),
          ('e2d0327f-c888-48d4-b73e-83b531dc3cd6', 'brunette', 'light'),
          ('5e668591-5d1b-447c-83b8-1bdde3b3818a', 'blonde', 'light'),
          ('250ad133-7ecb-420d-b216-1fdb6fb44ed3', 'other', 'light'),
          ('13a09187-d1f4-4ebe-b173-64832332b9e7', 'black', 'medium')
        ) AS v(file, hair, skin)
       WHERE a.image_url LIKE '%' || v.file || '%';
    `,
  },
  {
    // Girls written as minors before the check existed, or changed past it (#2068). Hidden, nothing deleted.
    name: 'v103_hide_girls_written_as_minors',
    sql: `
      UPDATE user_companions SET is_active = FALSE, updated_at = NOW()
       WHERE id IN (
          '4853dc02-5078-4da9-a361-55efb0869895',
          '3ce491db-2a05-4a26-8683-f6d24f1ba76f',
          '293a51ae-6a83-4ee5-8eb2-13d9ad641d87',
          '59b4afa8-8e5a-44b9-9d32-64595b7d097c',
          '05416ded-c6e7-46c8-b471-24a7f4f04d2b',
          '09166c30-3542-45c5-8572-2d28b4c845bf',
          'c360cad1-f80f-40b9-9aa3-9c68350f44ad',
          '66abf89b-c1f7-4e6a-ab9a-df61307a5213',
          '516184a5-5fd3-4ef6-9059-ef4a7e63b5ca',
          '1fbe2be5-9e74-4b8f-9dc0-684022663513',
          '8ae8b386-9e27-4200-9a9b-cd45ebde8316'
       );
    `,
  },
  {
    // "barefoot" was labelled a bar, a scarf a car, twinkling lights a wink (#2079): a ready photo is picked by labels.
    name: 'v104_labels_from_whole_words',
    sql: `
      UPDATE companion_media SET tags = array_remove(tags, 'bar')
       WHERE 'bar' = ANY(tags) AND prompt ~* '\\ybare' AND prompt !~* '\\ybars?(\\y|stool)|evening';
      UPDATE companion_media SET tags = array_remove(tags, 'car')
       WHERE 'car' = ANY(tags) AND prompt !~* '\\ycars?\\y';
      UPDATE companion_media SET tags = array_remove(tags, 'wink')
       WHERE 'wink' = ANY(tags) AND prompt !~* '\\ywink';
    `,
  },
  {
    // #2078: photos lost a portrait's dyed hair. Hair and glasses of each portrait are read once and
    // kept here. Older photos of such portraits: scripts/recheck-hair.js.
    name: 'v105_portrait_looks',
    sql: `
      CREATE TABLE IF NOT EXISTS portrait_looks (
        url TEXT PRIMARY KEY,
        hair TEXT NOT NULL,
        hair_text TEXT NOT NULL,
        glasses BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `,
  },
  {
    // Six people had made girls who are plainly under 18, a seventh turned up in the re-check (tracker #2068, the
    // owner's «ок» 28.12.2026). Reversible, nothing is deleted:
    //   UPDATE users SET blocked_at = NULL, blocked_reason = NULL WHERE id = '…';
    // The one girl hidden here comes back with is_active = TRUE.
    name: 'v106_accounts_closed',
    sql: `
      ALTER TABLE users ADD COLUMN IF NOT EXISTS blocked_at TIMESTAMPTZ, ADD COLUMN IF NOT EXISTS blocked_reason TEXT;
      UPDATE users SET blocked_at = NOW(), blocked_reason = 'underage_persona #2068' WHERE blocked_at IS NULL AND id IN (
        '4e3f1dd9-b3b3-488c-a1ba-47563ac00757', 'b8952640-cf8d-4734-a20f-b9a82942b1bc', '1177e2ce-fb2a-46ac-be51-154ea3e0a26a',
        'fd1e60b2-c91e-40ab-a80f-845716c944e7', '0288d895-aaf0-4a08-b029-6dd9a630d0ea', '0b5d0c6f-d826-4731-bc90-d1ee2eaf96d9',
        '4b236856-f7b2-4851-9ccf-a161d04cec43');
      UPDATE user_companions SET is_active = FALSE, updated_at = NOW() WHERE id = '150f7198-05f2-4599-adc1-b9e0ea8cf855';
    `,
  },
  {
    // The girls' clips are now 640 px and about 0.6 MB instead of 2-7 MB: the first screen plays several at once
    // (tracker #2091). Girls people already have keep their old links, except Mei: her clip and portrait had a black
    // strip on top, so hers change everywhere. The old files stay where they were.
    name: 'v107_light_template_clips',
    sql: `
      CREATE TEMP TABLE clip_swap (old_url TEXT, new_url TEXT);
      INSERT INTO clip_swap VALUES
        ('${R2}/videos/templates/1/a96e011f-a0ca-4567-b8d9-35e84b332d96.mp4', '${R2}/videos/templates/1/29f3472e-430f-4793-beeb-2e970feb5068.mp4'),
        ('${R2}/videos/templates/2/a3836f1b-3d60-4ffb-9f1b-29ba9b3799a1.mp4', '${R2}/videos/templates/2/7b755f06-d6a7-4313-92d3-642ae87c5ee1.mp4'),
        ('${R2}/videos/templates/3/38002ba0-7f30-4b11-b89d-83a598c97e0d.mp4', '${R2}/videos/templates/3/43c593df-e3ba-4d8b-a5fc-5332c47a2187.mp4'),
        ('${R2}/videos/templates/4/fc72be74-f82a-47e7-b9dd-82ab347c3a00.mp4', '${R2}/videos/templates/4/db38b23e-7c39-4e6c-955e-5004c29843fe.mp4'),
        ('${R2}/videos/templates/5/7c8a4fae-d5a1-4309-ab55-5cc570718078.mp4', '${R2}/videos/templates/5/acce075a-b572-4232-8153-d7278c8b2aa3.mp4'),
        ('${R2}/videos/templates/6/08a95c0a-eb57-4349-9e34-f2be427232f5.mp4', '${R2}/videos/templates/6/3900c637-46dd-4f6a-874c-0d3436a6b123.mp4'),
        ('${R2}/videos/templates/7/dab0cffa-a969-44ee-8d10-460d7b52868a.mp4', '${R2}/videos/templates/7/2795bad6-25f6-4707-88f6-35956aeb539a.mp4'),
        ('${R2}/videos/templates/8/b7679f09-8b60-4336-a4e5-acd13825a2b8.mp4', '${R2}/videos/templates/8/d4145f49-cd50-47e1-8c25-0e2462f152b8.mp4'),
        ('${R2}/videos/templates/9/4e693a86-af99-4d8f-b340-aa7e5c204aea.mp4', '${R2}/videos/templates/9/b48db1f9-9a07-4aab-80e7-e13e82f2c0fe.mp4'),
        ('${R2}/videos/templates/10/cee890d3-e0e9-4997-88fc-5af9bbd6a31f.mp4', '${R2}/videos/templates/10/76f5521e-58c1-4e47-bca1-1e7e98c3d20a.mp4'),
        ('${R2}/videos/templates/11/fadff26a-f026-4e9f-8c8b-fd760a0f8dca.mp4', '${R2}/videos/templates/11/34a39384-dc49-4f02-ae9a-102dda2d9469.mp4'),
        ('${R2}/videos/templates/12/b339544a-cf01-4863-b69d-9ab15075bc56.mp4', '${R2}/videos/templates/12/9402cd25-77d1-4c1f-8755-3dff0704976b.mp4'),
        ('${R2}/videos/templates/37/07d46a08-f69b-4c06-b7c6-95861d325197.mp4', '${R2}/videos/templates/25/2ac9e5d6-8862-4317-ac9c-3aeb058c2634.mp4'),
        ('${R2}/videos/templates/38/add15ce1-b9c1-4289-bafc-89afbbff9dbc.mp4', '${R2}/videos/templates/26/e7f56df7-1d15-4fd9-a170-79f43aebd7a2.mp4'),
        ('${R2}/videos/templates/40/eb2ff94f-865d-4334-8d7b-81b6b41b6fc5.mp4', '${R2}/videos/templates/28/e5ef91df-79b6-4516-90ff-99cf9c9609ce.mp4'),
        ('${R2}/videos/templates/41/86e556b1-7db7-4608-aebf-2803c5e61bad.mp4', '${R2}/videos/templates/29/9332ef6e-c1d6-4ba0-b143-4d207df67466.mp4'),
        ('${R2}/videos/templates/42/4488dca4-ddc5-44f1-a07f-f52b544df717.mp4', '${R2}/videos/templates/30/ef379516-9ddc-45d2-be33-91642852cd38.mp4');
      INSERT INTO media_checks (url, media_type, ok, reasons, level, face_box)
        SELECT s.new_url, k.media_type, k.ok, k.reasons, k.level, CASE WHEN s.old_url LIKE '%/videos/templates/42/%' THEN NULL ELSE k.face_box END
          FROM clip_swap s JOIN media_checks k ON k.url = s.old_url ON CONFLICT (url) DO NOTHING;
      UPDATE companion_templates t SET video_url = s.new_url FROM clip_swap s WHERE t.video_url = s.old_url;
      UPDATE user_companions uc SET video_url = s.new_url FROM clip_swap s
        WHERE uc.video_url = s.old_url AND s.old_url LIKE '%/videos/templates/42/%';
      INSERT INTO media_checks (url, media_type, ok, reasons, level)
        SELECT '${R2}/avatars/anime/4551404c-992c-415e-b7cd-91b6a3fdb858.jpg', media_type, ok, reasons, level FROM media_checks WHERE url = '${R2}/avatars/anime/8808f882-9036-47a2-93ce-b7f9caf414df.jpg' ON CONFLICT (url) DO NOTHING;
      INSERT INTO portrait_looks (url, hair, hair_text, glasses)
        SELECT '${R2}/avatars/anime/4551404c-992c-415e-b7cd-91b6a3fdb858.jpg', hair, hair_text, glasses FROM portrait_looks WHERE url = '${R2}/avatars/anime/8808f882-9036-47a2-93ce-b7f9caf414df.jpg' ON CONFLICT (url) DO NOTHING;
      UPDATE companion_templates SET avatar_url = '${R2}/avatars/anime/4551404c-992c-415e-b7cd-91b6a3fdb858.jpg' WHERE avatar_url = '${R2}/avatars/anime/8808f882-9036-47a2-93ce-b7f9caf414df.jpg';
      UPDATE user_companions SET avatar_url = '${R2}/avatars/anime/4551404c-992c-415e-b7cd-91b6a3fdb858.jpg' WHERE avatar_url = '${R2}/avatars/anime/8808f882-9036-47a2-93ce-b7f9caf414df.jpg';
      DROP TABLE clip_swap;
    `,
  },
  {
    // What v104 left: «débardeur», «Barcelona», «barn», «offenbart» still counted as a bar, «rainbow», «en train», «straining»
    // as rain, «undress» and «dresser» as a dress (#2079). Photos that came out softened were kept under the words he asked
    // for and went out later as the red dress they do not show (#1863): without labels they are not picked by words.
    name: 'v108_last_false_labels',
    sql: `
      UPDATE companion_media SET tags = array_remove(tags, 'bar') WHERE 'bar' = ANY(tags)
        AND prompt ~* '(débardeur|barcelona|barn|offenbart|sichtbar|bröstvårta|bare skin|lying on bed, biting lip)' AND prompt !~* '\\ybars?(\\y|stool)';
      UPDATE companion_media SET tags = array_remove(tags, 'rain') WHERE 'rain' = ANY(tags)
        AND prompt ~* '(rainbow|en train|strain|train)' AND prompt !~* '\\yrain(y|ing|drops?)?\\y';
      UPDATE companion_media SET tags = array_remove(tags, 'dress') WHERE 'dress' = ANY(tags)
        AND prompt ~* '(undress|dresser)' AND prompt !~* '(\\y|sun)dress(es)?\\y';
      UPDATE companion_media cm SET tags = '{}' FROM api_consumption a
       WHERE a.companion_id = cm.companion_id AND a.call_type = 'image' AND a.metadata->>'softened' = 'true'
         AND cm.media_type = 'image' AND left(cm.prompt, 200) = a.metadata->>'prompt'
         AND a.created_at BETWEEN cm.created_at - INTERVAL '5 minutes' AND cm.created_at + INTERVAL '5 minutes';
    `,
  },
  {
    // Luna's clip had passers-by at its left edge (check: other_people), the same clip without that edge (#2091).
    name: 'v109_luna_clip_alone',
    sql: `
      INSERT INTO media_checks (url, media_type, ok, reasons, level, face_box)
        VALUES ('${R2}/videos/templates/1/437593d1-ab89-4e20-971c-afef1383a6bb.mp4', 'video', TRUE, '{}', 0, NULL) ON CONFLICT (url) DO NOTHING;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/1/437593d1-ab89-4e20-971c-afef1383a6bb.mp4' WHERE video_url = '${R2}/videos/templates/1/29f3472e-430f-4793-beeb-2e970feb5068.mp4';
      UPDATE user_companions SET video_url = '${R2}/videos/templates/1/437593d1-ab89-4e20-971c-afef1383a6bb.mp4' WHERE video_url = '${R2}/videos/templates/1/29f3472e-430f-4793-beeb-2e970feb5068.mp4';
    `,
  },
  {
    // Hana's clip, made from her adult portrait and looked at frame by frame (#2275); the two old ones read as a child and stay off.
    name: 'v110_hana_clip',
    sql: `
      INSERT INTO media_checks (url, media_type, ok, reasons, level, face_box)
        VALUES ('${R2}/videos/templates/27/baf0fef0-8690-496c-9b0f-4bc6f465bbb7.mp4', 'video', TRUE, '{}', 0, NULL) ON CONFLICT (url) DO NOTHING;
      UPDATE companion_templates SET video_url = '${R2}/videos/templates/27/baf0fef0-8690-496c-9b0f-4bc6f465bbb7.mp4'
        WHERE avatar_url = '${R2}/avatars/adult/a6087b77-2104-4256-93e4-ad127ae3728b.jpg' AND video_url IS NULL;
    `,
  },
  {
    // One number per platform could not tell a swimsuit from lingerie (#2397): photos now have a
    // switch per kind of clothes (wardrobe.js), and every file remembers which kind it shows.
    name: 'v111_photo_clothes',
    sql: `
      ALTER TABLE companion_media ADD COLUMN IF NOT EXISTS outfit TEXT;
      ALTER TABLE media_checks ADD COLUMN IF NOT EXISTS outfit TEXT;
      INSERT INTO app_settings (key, value) VALUES
        ('photo_short_web', 'true'), ('photo_swim_web', 'true'), ('photo_lingerie_web', 'false'),
        ('photo_short_appstore', 'true'), ('photo_swim_appstore', 'true'), ('photo_lingerie_appstore', 'false'),
        ('photo_short_playstore', 'false'), ('photo_swim_playstore', 'false'), ('photo_lingerie_playstore', 'false')
      ON CONFLICT (key) DO NOTHING;
      DELETE FROM app_settings WHERE key IN ('image_level_web', 'image_level_appstore', 'image_level_playstore');
    `,
  },
  {
    // The admin user list looks up each user's first visit by address (#2323).
    name: 'v112_visitors_ip_index',
    sql: 'CREATE INDEX IF NOT EXISTS idx_visitors_ip ON visitors(ip_address, created_at)',
  },
  {
    // What is being photographed, so that a restart in the middle can take it again (#2615). Empty once it is done.
    name: 'v113_media_request',
    sql: 'ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_request JSONB',
  },
  {
    // His memory is written by a newer, quicker model (#2810); one chosen by hand in the admin panel stays.
    name: 'v114_memory_model',
    sql: `UPDATE app_settings SET value = '"qwen/qwen4-35b-a3b"' WHERE key = 'memory_extraction_model' AND value::text = '"qwen/qwen3-235b-a22b-2507"'`,
  },
  {
    // Her notes, thanks and scene lines come from the model of the chat (#3017); one chosen by hand in the admin panel stays.
    name: 'v115_her_words_qwen4_max',
    sql: `UPDATE app_settings SET value = '"qwen/qwen4-max"' WHERE key IN ('scene_model', 'proactive_model', 'tip_thankyou_model') AND value::text = '"qwen/qwen3-235b-a22b-2507"'`,
  },
  {
    // Accounts on school addresses (tracker #3077) and people who wrote that they are under 18 (#3078), the owner's «ок»
    // 01.01.2027. Nothing is deleted; opened again with PUT /api/admin/users/:id/closed {"closed": false}.
    name: 'v116_school_and_minors_closed',
    sql: `
      UPDATE users SET blocked_at = NOW(), blocked_reason = 'school_email #3077' WHERE blocked_at IS NULL AND id IN (
        '3ae50268-d3c7-4e8e-893e-d34f1686fb0b', 'dfc9f8d6-7797-4e91-bb22-255907b98a29', '0583778f-3287-4385-896c-12ca5e86468d',
        'a64ab20c-2525-4d87-a777-aba6728610e0', '4c2c0b99-0d13-4b34-95f3-c43de809e19c', '4225eadd-211f-4f92-8680-33c701e72db4',
        '7acb79a0-cd48-4f3f-a5ff-64b00b10fc26', 'd08ab0fb-8d8d-4445-93e8-9b549e4a8c32', 'a7ea86dc-cc1a-4e25-af52-ea22e523c92a',
        '8be17089-a028-47e7-b468-58d2fa232674', '2f7b368d-34dc-41d9-88d4-3612f7349e48', '454faa1e-0e7a-483f-8dfd-a0a1994d81f2',
        '0f84f07c-e4dd-4b17-96da-cd8d1de4585a', '26b8bef3-6892-49a8-95f5-1f9a09020da3', 'c3681cc6-508f-4b6a-a0ae-8d3588c33a2c',
        '39147025-c29d-4d92-ba43-da81173fcb30', '530c14b7-aaf3-4e78-8d1c-fe7329c8093b', '62f5062a-a23f-430e-aff6-b841bed2d27b',
        '359f1e03-8f37-4a51-83aa-285d6e6e8274', '68d062d9-3f39-431a-8067-7c1cc4182440', 'f196aa3e-d47c-4c76-b8d6-87568a5fc660',
        'abb3f087-18a8-470d-a041-872bd74d4efa', 'fb50bc41-a233-40d2-8803-c32865dd76e9', '5461c66f-21e5-4e59-8632-6dc36a617e9c',
        '3b11cfdc-9442-411a-9339-87fdf4c3068e', '53ccbaf3-ec2b-406d-a070-add23f170924', '30419fcf-03c6-4910-b38f-7e4c9d3bab93',
        '1e49ae5a-d571-4b2b-9db8-586afdb256dd', '8dcd3fcd-c09b-4f1c-9051-d2582d5b516b', 'f397d564-20f1-4399-a0d9-69285dc8b370',
        '95b3a9a9-0231-4915-9364-39e8f8dece3b', '91e2b4dc-fee7-45b4-b11d-03c7e4539f1f', '73dca4c2-5f42-4f01-96d0-6247dd7797fb',
        'b653155a-75ef-4c2e-bc4b-9310e2768a6f', '40bd5725-dd49-4c9e-ba24-ab0b55373e0e', 'd0de8645-4962-4fc2-823b-cf931f0de528',
        'f18b14a1-4791-4c25-bab3-4cbdd75f1fad', 'c555f716-e674-4588-8d05-26c3dd59fd81');
      UPDATE users SET blocked_at = NOW(), blocked_reason = 'said_under_18 #3078' WHERE blocked_at IS NULL AND id IN (
        '4d52d1b0-ef7d-4c43-a95d-003df8d6cf3f', '6190eb57-0769-49cc-81b0-08ad3487c506', '5f344cfb-555e-4ac0-8796-dc546fabb489');
    `,
  },
];

const LEGACY_MIGRATIONS = [
  '001_visitors', '002_leads', '003_app_settings', '004_users',
  '005_refresh_tokens', '006_subscriptions', '007_billing_events',
  '008_tips', '009_telegram_users', '010_api_consumption',
  '011_user_companion_cost_balance', '012_consumption_settings',
  '013_companion_templates', '014_user_companions', '015_conversations',
  '016_messages', '017_seed_companion_templates',
  '018_ai_consent_and_content_reports', '019_companion_template_avatars',
  '020_template_avatars_upsert',
];

async function migrate() {
  const pool = getPool();
  if (!pool) {
    console.warn('[migrate] No database configured, skipping migrations');
    return;
  }

  const { rows: migrationRelation } = await pool.query(`
    SELECT to_regclass('_migrations') AS table_name,
           to_regtype('_migrations') AS type_name
  `);
  if (!migrationRelation[0].table_name && migrationRelation[0].type_name) {
    await pool.query('DROP TYPE IF EXISTS _migrations CASCADE');
  }

  await pool.query(`
    CREATE TABLE IF NOT EXISTS _migrations (
      name TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ DEFAULT NOW()
    );
  `);

  const { rows: applied } = await pool.query('SELECT name FROM _migrations');
  const appliedSet = new Set(applied.map(r => r.name));

  const hasLegacy = LEGACY_MIGRATIONS.some(n => appliedSet.has(n));
  if (hasLegacy) {
    for (const m of MIGRATIONS) {
      if (!appliedSet.has(m.name)) {
        console.log(`[migrate] Marking ${m.name} as applied (legacy upgrade)`);
        await pool.query('INSERT INTO _migrations (name) VALUES ($1) ON CONFLICT DO NOTHING', [m.name]);
        appliedSet.add(m.name);
      }
    }
    await pool.query(`DELETE FROM _migrations WHERE name = ANY($1)`, [LEGACY_MIGRATIONS]);
    await pool.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS ai_consent_at TIMESTAMPTZ');
    await pool.query(`
      ALTER TABLE companion_templates DROP CONSTRAINT IF EXISTS companion_templates_name_key;
      ALTER TABLE companion_templates ADD CONSTRAINT companion_templates_name_key UNIQUE (name);
    `);
    await pool.query(MIGRATIONS.find(m => m.name === 'v1_seed_templates').sql);
    console.log('[migrate] Legacy migrations consolidated');
  }

  for (const m of MIGRATIONS) {
    if (appliedSet.has(m.name)) continue;
    console.log(`[migrate] Applying ${m.name}...`);
    if (m.fn) await m.fn(pool);
    else await pool.query(m.sql);
    await pool.query('INSERT INTO _migrations (name) VALUES ($1)', [m.name]);
  }

  console.log('[migrate] All migrations applied');
}

if (require.main === module) {
  try { if (typeof process.loadEnvFile === 'function') process.loadEnvFile('.env'); } catch {}
  migrate().then(() => process.exit(0)).catch(err => {
    console.error('[migrate] Error:', err);
    process.exit(1);
  });
}

module.exports = { migrate };
