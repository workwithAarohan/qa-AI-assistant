<#macro content>
  <footer class="aegis-footer">
    <p>${msg("aegisTagline")}</p>
    <p>${msg("aegisSignInHelp")}</p>
    <div class="aegis-appearance" hidden>
      <label for="aegis-appearance">${msg("aegisAppearance")}</label>
      <select id="aegis-appearance">
        <option value="system">${msg("aegisThemeSystem")}</option>
        <option value="light">${msg("aegisThemeLight")}</option>
        <option value="dark">${msg("aegisThemeDark")}</option>
      </select>
    </div>
  </footer>
</#macro>
