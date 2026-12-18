/**
 * Tailwind configuration for the pre-built stylesheet public/tailwind.css (replaces the slow Tailwind "Play CDN" script).
 * Same custom colours and fonts as the page always had. Rebuild with:  npm run build:assets
 */
module.exports = {
  content: ['./public/index.html', './api/chat.js'],
  theme: {
    extend: {
      fontFamily: { display: ['var(--font-heading)', 'Playfair Display', 'serif'], sans: ['var(--font-body)', 'Poppins', 'sans-serif'] },
      colors: {
        navy:   { DEFAULT: 'rgb(var(--c-navy) / <alpha-value>)', dark: 'rgb(var(--c-navy-dark) / <alpha-value>)', light: 'rgb(var(--c-navy-light) / <alpha-value>)' },
        sage:   { DEFAULT: 'rgb(var(--c-sage) / <alpha-value>)', light: 'rgb(var(--c-sage-light) / <alpha-value>)', dark: 'rgb(var(--c-sage-dark) / <alpha-value>)' },
        coral:  { DEFAULT: 'rgb(var(--c-coral) / <alpha-value>)', light: 'rgb(var(--c-coral-light) / <alpha-value>)', dark: 'rgb(var(--c-coral-dark) / <alpha-value>)' },
        umber:  { DEFAULT: '#8B6B52', light: '#A8886D' },
        cream:  { DEFAULT: '#FBF8F3' }
      }
    }
  }
};
