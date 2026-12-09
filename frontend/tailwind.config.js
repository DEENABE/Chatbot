/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{js,jsx}'],
  theme: {
    extend: {
      colors: {
        ink: {
          950: '#0a0d14',
          900: '#0d111b',
          850: '#141926',
          800: '#1a2030',
          700: '#252c40',
        },
        indigoCh: {
          400: '#7784e6',
          500: '#6370d6',
          600: '#4c5bc4',
        },
        bronze: {
          300: '#e5c694',
          400: '#d8b279',
          500: '#c59b5f',
          600: '#a67c3c',
        },
        gold: {
          300: '#e8cf8b',
          400: '#d9b75f',
          500: '#bd9134',
          600: '#967024',
        },
        ivory: {
          50: '#fbfaf7',
          100: '#f7f5f0',
          200: '#f1ede4',
          300: '#e7e1d4',
        },
      },
      boxShadow: {
        gold: '0 0 40px rgba(197, 155, 95, 0.14)',
        composer: 'var(--shadow-composer)',
        card: 'var(--shadow-sm)',
      },
      fontFamily: {
        sans: ['Inter', '-apple-system', 'BlinkMacSystemFont', 'Segoe UI', 'sans-serif'],
        serif: ['Newsreader', 'Georgia', 'serif'],
        mono: ['JetBrains Mono', 'Fira Code', 'Consolas', 'monospace'],
      },
    },
  },
  plugins: [],
};
