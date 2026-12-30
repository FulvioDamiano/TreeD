package com.treed.app;

import android.os.Bundle;
import androidx.activity.EdgeToEdge;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        // plugin locali: vanno registrati prima di super.onCreate
        registerPlugin(IncomingFilesPlugin.class);
        registerPlugin(TripPhotosPlugin.class); // foto della galleria scattate durante un'uscita
        super.onCreate(savedInstanceState);
        EdgeToEdge.enable(this);
    }
}
