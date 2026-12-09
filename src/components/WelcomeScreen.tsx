import { ArrowLeft, ArrowRight, Globe } from 'lucide-react';
import { t, type AppLang } from '../lib/i18n';

interface WelcomeScreenProps {
  lang: AppLang;
  onChangeLang: (lang: AppLang) => void;
  onNext: () => void;
}

const WELCOME_BG_IMAGE = '/assets/aistudio/6bca889858cb25f2b0250fd77bc62eeb_39fd084e.jpg';

// Exact copy preserved verbatim regardless of language setting per specification
const WELCOME_EXACT_COPY =
  'الموقع دا مفيهوش حاجه عدله لو واجهتك مشكله ملقتش حلقه او ملقتش مسلسل او فيلم كلمني وانا مش هحلهالك عشان انا معرفش زيي زيك وكمان البحث في المحتوى العربي مش شغال حلو هو عموما الموقع مش شغال حلو انا مش عارف انت جي ليه بس يعم حبيبي انك قررت انك تجرب الخرا دا';

export function WelcomeScreen({ lang, onChangeLang, onNext }: WelcomeScreenProps) {
  return (
    <div className="relative flex min-h-dvh w-full flex-col justify-between gap-6 overflow-x-clip bg-black px-[max(1rem,env(safe-area-inset-left))] pt-[max(1rem,env(safe-area-inset-top))] pb-[max(2rem,env(safe-area-inset-bottom))] text-white sm:px-6">
      {/* Welcome Screen Exclusive Background */}
      <div className="pointer-events-none absolute inset-0">
        <img
          src={WELCOME_BG_IMAGE}
          alt=""
          className="h-full w-full object-cover object-center opacity-90"
        />
        <div className="absolute inset-0 bg-gradient-to-b from-black/45 via-black/25 to-black/65" />
      </div>

      {/* Top Controls */}
      <div className="relative z-20 mx-auto flex w-full max-w-4xl items-center justify-between gap-3">
        <img
          src="/assets/aistudio/NYXO-removebg-preview_14e39015.png"
          alt="NYXO"
          className="h-8 w-auto object-contain brightness-0 invert drop-shadow-[0_2px_10px_rgba(0,0,0,0.9)]"
        />

        <div className="inline-flex items-center gap-1 rounded-[var(--nyxo-radius-control)] border border-white/25 bg-black/45 p-1 backdrop-blur-sm">
          <Globe className="mx-1.5 h-3.5 w-3.5 text-neutral-300" />
          <button
            type="button"
            onClick={() => onChangeLang('ar')}
            className={`min-h-[36px] rounded-[7px] px-3 py-1.5 text-xs font-bold transition ${
              lang === 'ar'
                ? 'bg-white text-black'
                : 'text-neutral-300 hover:text-white'
            }`}
          >
            عربي
          </button>
          <button
            type="button"
            onClick={() => onChangeLang('en')}
            className={`min-h-[36px] rounded-[7px] px-3 py-1.5 text-xs font-bold transition ${
              lang === 'en'
                ? 'bg-white text-black'
                : 'text-neutral-300 hover:text-white'
            }`}
          >
            English
          </button>
        </div>
      </div>

      {/* Transparent Center Content over Cat Image */}
      <div className="relative z-10 mx-auto my-auto w-full max-w-2xl bg-transparent p-3 text-center sm:p-10">
        <h1
          dir={lang === 'ar' ? 'rtl' : 'ltr'}
          className={`font-welcome text-3xl font-extrabold tracking-tight text-white [text-shadow:0_4px_24px_rgba(0,0,0,0.95)] sm:text-6xl ${
            lang === 'en' ? 'lowercase' : ''
          }`}
        >
          {t(lang, 'أهلاً بك في NYXO', 'welcome to nyxo')}
        </h1>

        <p
          dir="rtl"
          className="mx-auto mt-5 max-w-xl text-sm leading-loose font-semibold text-white [text-shadow:0_2px_14px_rgba(0,0,0,0.98)] sm:mt-6 sm:text-lg"
        >
          {WELCOME_EXACT_COPY}
        </p>

        <div className="mt-7 flex flex-col items-center justify-center gap-3 sm:mt-8 sm:flex-row">
          <button
            type="button"
            onClick={onNext}
            className="nyxo-ease inline-flex min-h-[48px] w-full max-w-[240px] items-center justify-center gap-2.5 rounded-[var(--nyxo-radius-control)] bg-white px-8 py-3 text-sm font-extrabold text-black shadow-2xl transition duration-200 hover:bg-neutral-200 sm:w-auto sm:min-w-[180px]"
          >
            <span>{t(lang, 'التالي', 'Next')}</span>
            {lang === 'ar' ? (
              <ArrowLeft className="h-4 w-4" />
            ) : (
              <ArrowRight className="h-4 w-4" />
            )}
          </button>
        </div>
      </div>

      <div aria-hidden="true" className="h-2" />
    </div>
  );
}
