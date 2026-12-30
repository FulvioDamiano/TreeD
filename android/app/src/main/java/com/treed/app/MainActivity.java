package com.treed.app;

import android.os.Bundle;
import android.webkit.WebView;
import androidx.activity.EdgeToEdge;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // plugin locali: vanno registrati prima di super.onCreate
        registerPlugin(IncomingFilesPlugin.class);
        registerPlugin(TripPhotosPlugin.class); // foto della galleria scattate durante un'uscita
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);

        // Tasto indietro: se la pagina ha aggiunto voci alla cronologia (history.pushState,
        // es. la pagina Sfide) torna indietro nella WebView, che genera "popstate" in JS;
        // altrimenti comportamento normale di Android (chiude/manda in background l'app).
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                WebView wv = getBridge() != null ? getBridge().getWebView() : null;
                if (wv != null && wv.canGoBack()) {
                    wv.goBack();
                    return;
                }
                setEnabled(false);
                getOnBackPressedDispatcher().onBackPressed();
                setEnabled(true);
            }
        });
    }
}
